import {
	execFileSync,
	spawnSync,
} from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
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
	pathToFileURL,
} from "node:url";
import {
	ROLE_TOOLS,
	StewardRuntime,
	assert,
	buildDir,
	check,
	ensureDirs,
	freshProject,
	hireApproved,
	hireMembers,
	load,
	loadTeam,
	readBoard,
	saveTeam,
	skip,
	stewardPaths,
	toolsForRole,
	wipeStewardState,
	writeBoard,
} from "./lib/context.mjs";

// ---- 称呼：对话里用 codename，不用内部 name ----
await check("回执用 codename 而不是内部 name", async () => {
	const { dir } = freshProject("codename");
	const seen = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: (text) => seen.push(text),
	});
	runtime.start();
	await hireApproved(runtime, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	assert(runtime.codenameOf("w1") === "阿岩", `codenameOf 应回代号，得到 ${runtime.codenameOf("w1")}`);
	assert(runtime.codenameOf("nobody") === "nobody", "未知成员应退回 name");
	runtime.stop();
});

// ---- 插入模式：不排队 ----
await check("插入模式：成员忙时新活插进当前回合，而不是排队等", async () => {
	const { dir } = freshProject("insert");
	const { saveTeam } = await import(pathToFileURL(join(buildDir, "team/team.js")).href);
	const { stewardPaths } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);
	// 直接铺一份已经有成员的 team.json，绕开 hire。
	const paths2 = stewardPaths(dir);
	ensureDirs(paths2);
	saveTeam(paths2, {
		root: dir,
		departments: [{ name: "docs" }],
		members: {
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "docs" },
		},
	});

	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: () => {},
	});
	// 只替换 pool，验的是「有没有走 followUp、有没有真的等 settled」。
	// 现在走 runTask（报告 H4 的三态结局），所以替换的是它。
	const calls = [];
	runtime.pool.runTask = async (name, text) => {
		calls.push({ name, text });
		return { status: "done", text: "done" };
	};
	runtime.start();
	await runtime.executeTask("t-test-1", "w1", "读一下 package.json", join(paths2.reports, "t-test-1.md"));
	assert(calls.length === 1, `executeTask 应调用 runTask 一次，实际 ${calls.length}`);
	assert(calls[0].name === "w1", `派活对象错了：${calls[0].name}`);
	assert(calls[0].text.includes("新增任务 t-test-1"), `触发消息应指明任务编号：${calls[0].text}`);
	assert(runtime.memberContextOf("w1").state.includes("读一下 package.json"), "成员状态块 [TASKS] 应包含完整任务原文");
	runtime.stop();
});

// ---- 角色工具集 ----
await check("角色工具集：reviewer 没有写权限，planner 纯只读", () => {
	assert(!toolsForRole("reviewer").includes("write"), "reviewer 不该有 write");
	assert(!toolsForRole("reviewer").includes("edit"), "reviewer 不该有 edit");
	assert(toolsForRole("reviewer").includes("bash"), "reviewer 要能跑测试");
	assert(!toolsForRole("planner").includes("bash"), "planner 不该能跑命令");
	assert(!toolsForRole("planner").includes("write"), "planner 不该能写文件");
	assert(toolsForRole("worker").includes("write"), "worker 要能写");
	assert(toolsForRole("manager").includes("talk"), "manager 要能派活");
	assert(!toolsForRole("worker").includes("hire"), "worker 不该能招人");
	assert(toolsForRole("unknown-role").join() === ROLE_TOOLS.worker.join(), "未知角色按 worker");
});

await check("codemode：全角色含 codemode、控制流工具标 model-only、配置支持开关且面板能摘要代码首行", async () => {
	const { load, statusModule } = await import("./lib/context.mjs");
	const { pickConfig } = await load("project/config.js");
	const { registerBossTools } = await load("tools/boss/index.js");
	const { createMemberTools } = await load("tools/member/index.js");
	const { createMemberPlanTool } = await load("tools/member/plan.js");
	const { rackSpawnEnv } = await load("rack/host.js");
	for (const role of ["manager", "worker", "reviewer", "planner"]) {
		assert(toolsForRole(role).includes("codemode"), `${role} 默认工具表应包含 codemode`);
		assert(toolsForRole(role).includes("plan"), `${role} 默认工具表应包含 plan`);
	}
	assert(toolsForRole("manager").includes("update_task"), "manager 默认工具表应包含 update_task");
	assert(toolsForRole("manager").includes("rework_task"), "manager 默认工具表应包含 rework_task");
	assert(!toolsForRole("worker").includes("update_task"), "worker 不应持有 update_task");
	assert(!toolsForRole("worker").includes("rework_task"), "worker 不应持有 rework_task");

	// 全量双侧 exposure 矩阵校验：控制流/审批/组织/破坏性/状态机一律 model-only，纯只读 get_task 放开给脚本批量查询。
	const bossTools = new Map();
	registerBossTools({ registerTool: (tool) => bossTools.set(tool.name, tool) }, () => {}, () => {}, () => {});
	const expectedBossModelOnly = new Set([
		"wait", "pause", "resume", "hire", "fire", "dept", "worktree",
		"create_task", "board", "note",
		"update_task", "rework_task", "finish_task", "plan", "talk",
	]);
	const expectedBossOpen = new Set(["get_task"]);
	for (const [name, tool] of bossTools) {
		if (expectedBossModelOnly.has(name)) {
			assert(tool.exposure === "model-only", `boss 工具 ${name} 必须标为 model-only`);
		} else {
			assert(expectedBossOpen.has(name), `未知 boss 工具 ${name} 未登记在 exposure 矩阵`);
			assert(tool.exposure !== "model-only", `boss 工具 ${name} 不应标为 model-only`);
		}
	}
	assert(
		bossTools.get("get_task").description.includes("tools.getTask"),
		"boss get_task 描述应说明 codemode 驼峰调用名 tools.getTask",
	);
	const bossPlanTool = bossTools.get("plan");
	assert("taskId" in bossPlanTool.parameters.properties, "boss plan 应开放可选 taskId 以支持多根任务");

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
			assert(tool.exposure === "model-only", `member 工具 ${name} 必须标为 model-only`);
		} else {
			assert(expectedMemberOpen.has(name), `未知 member 工具 ${name} 未登记在 exposure 矩阵`);
			assert(tool.exposure !== "model-only", `member 工具 ${name} 不应标为 model-only`);
		}
	}
	assert(
		memberTools.get("get_task").description.includes("tools.getTask"),
		"member get_task 描述应说明 codemode 驼峰调用名 tools.getTask",
	);

	const workerPlanTool = createMemberPlanTool(1, () => [], () => true, "worker");
	assert(workerPlanTool.exposure === "model-only", "member plan 应标为 model-only");
	for (const multiRole of ["manager", "worker", "reviewer", "planner"]) {
		const multiPlanTool = createMemberPlanTool(1, () => [], () => true, multiRole);
		assert("taskId" in multiPlanTool.parameters.properties, `多活跃/恢复可达的 ${multiRole} 的 plan 应开放可选 taskId`);
	}

	// rackSpawnEnv：默认按 rackSize 透传 PI_CODEMODE_MAX_WORKERS，避免同 rack 6 人抢 2 槽饿死，且尊重显式配置。
	assert(rackSpawnEnv(6, {}).PI_CODEMODE_MAX_WORKERS === "6", "rackSize=6 应透传 PI_CODEMODE_MAX_WORKERS=6");
	assert(rackSpawnEnv(1, {}).PI_CODEMODE_MAX_WORKERS === "2", "rackSize<2 至少保留默认 2 槽");
	assert(
		rackSpawnEnv(6, { PI_CODEMODE_MAX_WORKERS: "12" }).PI_CODEMODE_MAX_WORKERS === "12",
		"用户显式设置的 PI_CODEMODE_MAX_WORKERS 不得被覆盖",
	);
	assert(pickConfig({}, "config.json").codemode === true, "默认应启用 codemode");
	assert(pickConfig({ codemode: false }, "config.json").codemode === false, "config 应支持关闭 codemode");
	const preview = statusModule.describeTool("codemode", {
		code: "// @options: {\"timeout_ms\": 5000}\n\nconst out = await tools.ls({});\nreturn out;",
	});
	assert(preview === "codemode const out = await tools.ls({});", `面板应提取首行有效 JS：${preview}`);
	const planPreview = statusModule.describeTool("plan", {
		steps: [
			{ title: "梳理调用链", status: "completed" },
			{ title: "补齐回归测试", status: "in_progress" },
		],
	});
	assert(planPreview === "plan 1/2 · 补齐回归测试", `面板应兼容 completed 状态预览进度：${planPreview}`);
});

// ---- 黑板 ----
await check("黑板：ensureDirs 建出空的 board.md，写入可读回", () => {
	const { paths } = freshProject("board");
	assert(readBoard(paths) === "", "初始应为空");
	writeBoard(paths, "# 目标\n- 修 README\n");
	assert(readBoard(paths).includes("修 README"), "写回失败");
});

// ---- 状态目录兼容 ----
await check("路径：默认团队统一落入 teams/default，不回退旧平铺目录；新旧 .steward/teams/default 并存时新位置优先", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-legacy-roster-"));
	try {
		// 旧平铺 .pi/steward/team.json 与 .steward/team.json 都不再被默认团队回退读取
		mkdirSync(join(dir, ".steward"), { recursive: true });
		writeFileSync(join(dir, ".steward", "team.json"), JSON.stringify({ members: { flatOld: { name: "flatOld", role: "worker" } } }));
		mkdirSync(join(dir, ".pi/steward"), { recursive: true });
		writeFileSync(join(dir, ".pi/steward", "team.json"), JSON.stringify({ members: { flatNew: { name: "flatNew", role: "worker" } } }));
		const defaultPaths = stewardPaths(dir);
		assert(defaultPaths.root === join(dir, ".pi/steward/teams/default"), `默认团队必须落入 teams/default：${defaultPaths.root}`);
		assert(!loadTeam(defaultPaths).members.flatOld && !loadTeam(defaultPaths).members.flatNew, "不得回退读取旧平铺 team.json");

		// 新旧 .steward/teams/default 并存时，新位置空壳不遮住旧 teams/default 花名册，新位置有 team.json 后优先
		const legacyDef = join(dir, ".steward/teams/default");
		mkdirSync(legacyDef, { recursive: true });
		const legacyPaths = stewardPaths(dir);
		assert(legacyPaths.root === legacyDef, `旧 .steward/teams/default 存在时应读旧位置：${legacyPaths.root}`);
		const oldTeam = loadTeam(legacyPaths);
		hireMembers(oldTeam, legacyPaths, [{ name: "w1", role: "worker" }]);
		saveTeam(legacyPaths, oldTeam);

		const preferredDef = join(dir, ".pi/steward/teams/default");
		mkdirSync(preferredDef, { recursive: true });
		const resumed = stewardPaths(dir);
		assert(resumed.root === legacyDef && loadTeam(resumed).members.w1, "新位置 teams/default 只有空壳时仍应读到旧花名册");
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify({ ...oldTeam, members: {} }));
		assert(stewardPaths(dir).root === preferredDef, "新位置 teams/default 已有花名册时使用新位置，即使团队为空");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("路径：半迁移（旧 teams/default + 新命名团队）不吞旧花名册，完整迁移才切新位置", async () => {
	const pathsMod = await load("project/paths.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-half-migration-"));
	try {
		// 旧布局：默认团队 w1 在 .steward/teams/default，另有一个旧版命名团队在 .steward/teams/legacy-foo。
		const legacy = join(dir, ".steward");
		const legacyDef = join(legacy, "teams", "default");
		mkdirSync(legacyDef, { recursive: true });
		const oldPaths = stewardPaths(dir);
		assert(oldPaths.root === legacyDef, `新位置不存在时默认团队应落旧 teams/default：${oldPaths.root}`);
		const oldTeam = loadTeam(oldPaths);
		hireMembers(oldTeam, oldPaths, [{ name: "w1", role: "worker" }]);
		saveTeam(oldPaths, oldTeam);
		// 旧布局里新建命名团队仍落旧目录（当时新位置还不存在）；新位置出现后新建的落新位置。
		assert(stewardPaths(dir, "fresh-foo").root === join(legacy, "teams", "fresh-foo"), "纯旧布局新建命名团队应落旧目录");
		const legacyNamed = stewardPaths(dir, "legacy-foo");
		assert(legacyNamed.root === join(legacy, "teams", "legacy-foo"), `旧版命名团队应在旧目录：${legacyNamed.root}`);
		mkdirSync(legacyNamed.root, { recursive: true });
		const legacyNamedTeam = loadTeam(legacyNamed);
		hireMembers(legacyNamedTeam, legacyNamed, [{ name: "lf1", role: "worker" }]);
		saveTeam(legacyNamed, legacyNamedTeam);

		// 新位置局部就绪：部分迁移建出了 .pi/steward/teams/new-foo，默认团队花名册仍只在旧目录。
		const preferred = join(dir, ".pi/steward");
		const preferredDef = join(preferred, "teams", "default");
		const newNamedRoot = join(preferred, "teams", "new-foo");
		mkdirSync(newNamedRoot, { recursive: true });
		const newNamed = stewardPaths(dir, "new-foo");
		assert(newNamed.root === newNamedRoot, `已存在的命名团队目录应就地使用：${newNamed.root}`);
		mkdirSync(newNamed.root, { recursive: true });
		const newNamedTeam = loadTeam(newNamed);
		hireMembers(newNamedTeam, newNamed, [{ name: "nf1", role: "worker" }]);
		saveTeam(newNamed, newNamedTeam);

		// 半迁移重启：默认团队仍读旧 teams/default，整组不拆开。
		const half = stewardPaths(dir);
		assert(half.root === legacyDef, `半迁移时默认团队应继续读旧 teams/default：${half.root}`);
		assert(loadTeam(half).members.w1, "半迁移重启不得把默认团队花名册读空");
		assert(half.team === join(legacyDef, "team.json") && half.tasks === join(legacyDef, "tasks.json"), "花名册与账本整组留在旧目录，不拆开");
		const names = pathsMod.listTeamNames(dir);
		assert(names.includes("legacy-foo") && names.includes("new-foo"), `新旧命名团队都要列出来：${names.join(",")}`);
		assert(stewardPaths(dir, "fresh-bar").root === join(preferred, "teams", "fresh-bar"), "半迁移时新建命名团队应落新位置");
		assert(pathsMod.teamExists(dir, "legacy-foo") && pathsMod.teamExists(dir, "new-foo"), "两处命名团队都应视为存在");
		assert(stewardPaths(dir, "legacy-foo").root === legacyNamed.root && loadTeam(stewardPaths(dir, "legacy-foo")).members.lf1, "旧版命名团队入口仍可用");
		assert(pathsMod.activeTeamFile(dir) === join(preferred, "active-team"), "项目指针属于项目级文件，写在新位置");

		// 激活旧版命名团队：指针写在新位置，但指向旧目录的团队时仍然认得。
		pathsMod.writeActiveTeam(dir, "legacy-foo");
		assert(pathsMod.readActiveTeam(dir) === "legacy-foo", "active-team 指向旧目录的命名团队应生效");
		assert(stewardPaths(dir).root === legacyNamed.root, `按指针解析应落到旧目录命名团队：${stewardPaths(dir).root}`);
		pathsMod.writeActiveTeam(dir, "default");

		// 完整迁移：新位置 teams/default 有了自己的 team.json → 默认团队切新位置，旧数据原样保留。
		mkdirSync(preferredDef, { recursive: true });
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify(oldTeam));
		const migrated = stewardPaths(dir);
		assert(migrated.root === preferredDef && loadTeam(migrated).members.w1, "完整迁移后应读新位置花名册");
		assert(existsSync(join(legacyDef, "team.json")) && loadTeam(oldPaths).members.w1, "旧数据不得被覆盖或删除");

		// 冲突：新旧各有完整花名册时以新位置为准，旧文件仍原样保留。
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify({ ...oldTeam, members: {} }));
		assert(stewardPaths(dir, "default").root === preferredDef, "冲突数据以新位置为准");
		assert(loadTeam(oldPaths).members.w1, "冲突时旧花名册不被改写");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- 清除全部设定 ----
await check("clear：新旧 teams/default 目录都删掉，保留项目级 config.json 与其他命名团队", () => {
	const { dir, paths } = freshProject("wipe");
	// 造点内容，确认不是只删空目录；同时放入项目共享配置，clear 不得误删项目共享配置。
	writeFileSync(paths.projectConfig, JSON.stringify({ maxTeamSize: 20 }));
	writeFileSync(join(paths.root, "team.json"), JSON.stringify({ members: { w1: {} } }));
	mkdirSync(join(dir, ".steward/teams/default"), { recursive: true });
	writeFileSync(join(dir, ".steward/teams/default/team.json"), "{}");
	const { removed } = wipeStewardState(dir);
	assert(removed.length === 2, `应删两个位置，实际 ${removed.join(",")}`);
	assert(!existsSync(paths.root), ".pi/steward/teams/default 还在");
	assert(!existsSync(join(dir, ".steward/teams/default")), ".steward/teams/default 还在");
	assert(existsSync(paths.projectConfig), "clear 默认团队不得误删项目级 .pi/steward/config.json");
	// 幂等：再删一次不报错、返回空。
	assert(wipeStewardState(dir).removed.length === 0, "第二次应该没东西可删");
	// 不许伤到代码/别的插件状态。
	assert(existsSync(join(dir, ".pi")), ".pi 目录被误删");
});

await check("只读沙箱：reviewer 默认启用 bwrap 改写 bash，禁用或无沙箱时安全降级且不破坏配置", async () => {
	const { load } = await import("./lib/context.mjs");
	const { DEFAULT_CONFIG } = await load("team/types.js");
	const { pickConfig } = await load("project/config.js");
	const { rewriteReadOnlyBashToolCall, sandboxCommand } = await load("workflow/readonly.js");

	assert(DEFAULT_CONFIG.readonlySandbox === true, "默认应启用只读角色沙箱 readonlySandbox");
	assert(pickConfig({}, "config.json").readonlySandbox === true, "缺省配置 readonlySandbox 应为 true");
	assert(pickConfig({ readonlySandbox: false }, "config.json").readonlySandbox === false, "应支持配置关闭 readonlySandbox");

	const dir = mkdtempSync(join(tmpdir(), "steward-ro-sandbox-"));
	try {
		const nonBash = { toolName: "read", input: { path: "README.md" } };
		assert(rewriteReadOnlyBashToolCall(nonBash, dir, { enabled: true, sandboxAvailable: () => true }) === false, "非 bash 工具不应改写");

		const disabled = { toolName: "bash", input: { command: "git status" } };
		assert(rewriteReadOnlyBashToolCall(disabled, dir, { enabled: false, sandboxAvailable: () => true }) === false, "关闭开关时不应改写");
		assert(disabled.input.command === "git status", "关闭时应保持原命令");

		const unavailable = { toolName: "bash", input: { command: "git status" } };
		assert(rewriteReadOnlyBashToolCall(unavailable, dir, { enabled: true, sandboxAvailable: () => false }) === false, "无沙箱时应退回原命令");
		assert(unavailable.input.command === "git status", "无沙箱降级时不得破坏原命令");

		const wrapped = { toolName: "bash", input: { command: "echo 'hi' && git status" } };
		const rewrote = rewriteReadOnlyBashToolCall(wrapped, dir, { enabled: true, sandboxAvailable: () => true });
		if (sandboxCommand("true", dir)) {
			assert(
				rewrote === true &&
					(wrapped.input.command.startsWith("bwrap") || wrapped.input.command.includes("/bwrap")) &&
					wrapped.input.command.includes("--ro-bind") &&
					wrapped.input.command.includes("git status"),
				`可用 bwrap 时应把命令包裹在只读挂载里：${wrapped.input.command}`,
			);
		} else {
			assert(rewrote === false && wrapped.input.command === "echo 'hi' && git status", "当前环境无 bwrap 时应静默回退");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("临时清理：仅清理超 30 分钟且无活跃改动/无锁/非排除的 steward 临时目录，并受预算限制", async () => {
	const { load } = await import("./lib/context.mjs");
	const { sweepStaleTempDirs, DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER, markManagedTempDir } = await load("project/tmp-cleanup.js");
	const { acquireProjectLock } = await load("project/lock.js");

	const root = mkdtempSync(join(tmpdir(), "tmp-cleanup-suite-"));
	const now = 1_800_000_000_000;
	const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
	const recentSec = (now - 120_000) / 1000;
	const touch = (target, sec) => utimesSync(target, sec, sec);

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
			assert(maxDeleteRes.removed.length === 1, `maxDelete=1 时本轮只能删 1 个，实际 ${JSON.stringify(maxDeleteRes)}`);
			assert(maxDeleteRes.skippedBudget === 1, `触达 maxDelete 上限时应记入 skippedBudget：${JSON.stringify(maxDeleteRes)}`);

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

		assert(!existsSync(oldSteward) && !existsSync(oldPiSteward), "超 30 分钟且无锁的 steward 临时目录均应被清理");
		assert(existsSync(freshDir), "未满 30 分钟的新临时目录不得清理");
		assert(existsSync(unowned) && existsSync(join(unowned, "draft.txt")), "无归属标记的同前缀目录及其内容一律不得删除");
		assert(sweepRes.skippedUnowned >= 1, `无归属标记的同前缀目录应计入 skippedUnowned：${JSON.stringify(sweepRes)}`);
		assert(existsSync(deepUnknown), "超出扫描深度仍可能有新写入时无法确认，必须保留");
		assert(existsSync(symlinkMarkerDir) && existsSync(join(symlinkMarkerDir, "payload.txt")), "标记为符号链接的目录不得清理");
		assert(existsSync(dirMarkerDir) && existsSync(join(dirMarkerDir, "payload.txt")), "标记不是普通文件的目录不得清理");
		assert(existsSync(deepActive) && existsSync(nestedFile), "内部近期活跃写入的临时目录不得清理");
		assert(existsSync(otherApp), "非 steward 前缀目录不得触碰");
		assert(existsSync(symlinkEntry) && existsSync(symlinkTarget), "符号链接及目标目录不得删除");
		assert(existsSync(excludedDir), "exclude 排除目录不得删除");
		assert(existsSync(lockedDir) && sweepRes.skippedLocked >= 1, `活跃 SQLite 锁占用的目录必须跳过：${JSON.stringify(sweepRes)}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await check(
	"临时清理：清扫撞 0500 子目录报 EACCES 时保留原归属标记（原字节），不降级为 skippedUnowned，恢复权限后二扫成功删除",
	async () => {
		const { load } = await import("./lib/context.mjs");
		const { sweepStaleTempDirs, DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER } = await load("project/tmp-cleanup.js");

		// 0500 子目录挡得住的只有非 root 的 POSIX 运行时。
		if (process.platform === "win32") skip("win32 没有 POSIX 目录权限语义，造不出 EACCES");
		if (process.getuid?.() === 0) skip("root 下 0500 挡不住递归删除，造不出 EACCES");

		const root = mkdtempSync(join(tmpdir(), "tmp-cleanup-eacces-"));
		const now = 1_800_000_000_000;
		const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
		const touch = (target, sec) => utimesSync(target, sec, sec);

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
			assert(first.errors >= 1, `撞 0500 子目录应记入 errors：${JSON.stringify(first)}`);
			assert(first.removed.length === 0, `未真正删除时不得计入 removed：${JSON.stringify(first)}`);
			assert(existsSync(dir), "rmSync 半途失败后目录仍在，必须保留");
			assert(
				first.skippedUnowned === 0,
				`保留标记后不得降级为 skippedUnowned：${JSON.stringify(first)}`,
			);
			assert(existsSync(markerPath), "清扫失败后归属标记必须仍在（否则下一轮会被当成无主残留永久滞留）");
			assert(
				readFileSync(markerPath, "utf8") === markerBytes,
				`复原必须原样写回原标记（pid/createdAt 不得改），实际 ${readFileSync(markerPath, "utf8").slice(0, 80)}`,
			);

			// 恢复权限后第二次清扫：这次应当真正删掉，且不再报错。
			chmodSync(blocked, 0o700);
			unlocked = true;
			const second = sweepStaleTempDirs({ baseDir: root, now, maxDurationMs: 5_000 });
			assert(second.errors === 0, `恢复权限后二次清扫不应再报错：${JSON.stringify(second)}`);
			assert(second.removed.includes(dir), `恢复权限后应成功删除该目录：${JSON.stringify(second)}`);
			assert(!existsSync(dir), "二次清扫成功后目录必须已从磁盘消失");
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
	},
);

await check("日志路径归口：metrics / task-history / timeline / token-trace 落入 logs/ 且兼容合并读取旧扁平位置", async () => {
	const { load } = await import("./lib/context.mjs");
	const { legacyLogFile } = await load("project/paths.js");
	const { appendTaskMetric, readTaskMetrics } = await load("workflow/metrics.js");
	const { appendTaskHistory, readTaskHistory } = await load("workflow/task-history.js");
	const { ViewFeed } = await load("tui/view/feed.js");

	const { dir, paths } = freshProject("logs-unify");
	assert(paths.logs === join(paths.root, "logs"), `logs 目录应为 ${join(paths.root, "logs")}，实际 ${paths.logs}`);
	assert(paths.metrics === join(paths.logs, "metrics.jsonl"), `metrics 应落入 logs/：${paths.metrics}`);
	assert(paths.taskHistory === join(paths.logs, "task-history.jsonl"), `taskHistory 应落入 logs/：${paths.taskHistory}`);
	assert(paths.timeline === join(paths.logs, "timeline.jsonl"), `timeline 应落入 logs/：${paths.timeline}`);
	assert(paths.tokenTrace === join(paths.logs, "token-trace.jsonl"), `tokenTrace 应落入 logs/：${paths.tokenTrace}`);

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

	assert(existsSync(paths.metrics) && existsSync(paths.taskHistory), "新写入必须落到 logs/ 下");
	assert(
		readFileSync(legacyMetrics, "utf8").trim().split(/\r?\n/).length === 1 &&
			readFileSync(legacyHistory, "utf8").trim().split(/\r?\n/).length === 1,
		"新写入不得改写旧位置文件",
	);

	const metrics = readTaskMetrics(paths);
	assert(
		metrics.length === 2 && metrics[0].taskId === "t-old" && metrics[1].taskId === "t-new",
		`readTaskMetrics 应合并新旧两条：${JSON.stringify(metrics)}`,
	);
	const history = readTaskHistory(paths);
	assert(
		history.length === 2 && history[0].taskId === "t-old" && history[1].taskId === "t-new",
		`readTaskHistory 应合并新旧两条：${JSON.stringify(history)}`,
	);

	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacyTimeline);
	const added = feed.pushMessage({ from: "w1", to: "boss", kind: "report", taskId: "t-new", summary: "新消息", ts: 3500 });
	assert(added.id !== "m-2" && !feed.allMessages().some((one) => one !== added && one.id === added.id), `接续旧历史后新消息 ID 不得与旧记录 m-1/m-2 撞车，实际 ${added.id}`);
	assert(feed.allMessages().length === 2, "内存流水线应合并旧+新消息");
	assert(existsSync(paths.timeline), "新消息应落入 logs/timeline.jsonl");
	assert(
		readFileSync(legacyTimeline, "utf8").trim().split(/\r?\n/).length === 1,
		`旧 timeline.jsonl 不应被改写，目录=${dir}`,
	);
});

/** 指标记录夹具：只保留读取路径真正关心的字段，便于按 ts 序列比对。 */
const metricRecord = (taskId, usageInput = 10, status = "done") => ({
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
const diskTaskIds = (file) => {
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
const hotTaskIds = (readTaskMetrics, paths) => readTaskMetrics(paths).map((r) => r.taskId).join(",");

const writeMetricRows = (file, rows) =>
	writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");

await check("metrics 读取缓存：指纹完全一致才复用解析，任何变化一律整份重解（同 inode 改写/截断/换 inode/追加）", async () => {
	const { load } = await import("./lib/context.mjs");
	const { appendTaskMetric, readTaskMetrics } = await load("workflow/metrics.js");

	const { dir, paths } = freshProject("metrics-cache-fingerprint");
	mkdirSync(paths.logs, { recursive: true });
	/** 热读必须等于磁盘原文冷读（缓存只要能改变观测结果，这里就会不等）。 */
	const coldAssert = (label) => {
		const hot = hotTaskIds(readTaskMetrics, paths);
		const cold = diskTaskIds(paths.metrics).join(",");
		assert(hot === cold, `${label}：热读必须等于冷读，hot=${hot} cold=${cold}`);
		return hot;
	};

	// A) 指纹不变时重复读结果稳定（命中缓存路径）。
	writeMetricRows(paths.metrics, [metricRecord("t-1"), metricRecord("t-2")]);
	assert(hotTaskIds(readTaskMetrics, paths) === "t-1,t-2", "首读应为 t-1,t-2");
	assert(coldAssert("指纹不变重复读") === "t-1,t-2", "指纹不变时重复读必须仍为 t-1,t-2");

	// B) 追加后下一次读立刻可见，且不重复既有记录。
	appendTaskMetric(paths, metricRecord("t-3"));
	assert(hotTaskIds(readTaskMetrics, paths) === "t-1,t-2,t-3", "追加后必须立刻可见");

	// C) 同 inode 原地改写：只改中间行且体积变大（末行链与旧行数都还在，增量续读会漏掉）。
	const inoBefore = statSync(paths.metrics).ino;
	writeMetricRows(paths.metrics, [metricRecord("t-1"), metricRecord("t-9"), metricRecord("t-3"), metricRecord("t-4")]);
	assert(statSync(paths.metrics).ino === inoBefore, "夹具要求原地改写（同 inode）");
	assert(coldAssert("同 inode 中间行改写") === "t-1,t-9,t-3,t-4", "同 inode 改写必须整份重解");

	// D) 同 inode 同体积改写：只能靠 mtime/ctime 指纹失配重解。
	writeMetricRows(paths.metrics, [metricRecord("t-20"), metricRecord("t-21")]);
	const sameSize = statSync(paths.metrics).size;
	writeMetricRows(paths.metrics, [metricRecord("t-30"), metricRecord("t-31")]);
	const later = new Date(Date.now() + 1000);
	utimesSync(paths.metrics, later, later); // 拉开 mtime，避免连续写落入同一毫秒
	assert(statSync(paths.metrics).ino === inoBefore, "夹具要求同 inode");
	assert(statSync(paths.metrics).size === sameSize, "夹具要求同体积");
	assert(coldAssert("同 inode 同体积改写") === "t-30,t-31", "同体积改写必须整份重解");

	// E) 换 inode（rename 覆盖）：不得复用旧 inode 的解析结果。
	const staging = join(paths.logs, "staging.jsonl");
	writeMetricRows(staging, [metricRecord("t-50"), metricRecord("t-51"), metricRecord("t-52")]);
	renameSync(staging, paths.metrics);
	assert(statSync(paths.metrics).ino !== inoBefore, "夹具要求换 inode");
	assert(coldAssert("换 inode") === "t-50,t-51,t-52", "换 inode 必须重新解析");

	// F) 原地截断（同 inode 变小）：不得保留旧记录。
	writeMetricRows(paths.metrics, [metricRecord("t-60")]);
	assert(coldAssert("原地截断") === "t-60", "截断后必须只返回剩余记录");

	// G) 坏行跳过语义不变；文件消失（ENOENT）返回空而非报错。
	appendFileSync(paths.metrics, '{"version":1,' , "utf8");
	assert(coldAssert("尾部坏半行") === "t-60", "坏半行必须跳过");
	rmSync(paths.metrics);
	assert(readTaskMetrics(paths).length === 0, "ENOENT 仍应返回空数组");
	assert(coldAssert("文件消失后") === "", "文件消失后热读也应为空");
	rmSync(dir, { recursive: true, force: true });
});

await check("metrics 读取缓存：legacy 与当前文件合并口径/顺序不变，改写上一轮返回值不得写脏缓存", async () => {
	const { load } = await import("./lib/context.mjs");
	const { legacyLogFile } = await load("project/paths.js");
	const { readTaskMetrics } = await load("workflow/metrics.js");

	const { dir, paths } = freshProject("metrics-cache-merge-isolation");
	mkdirSync(paths.logs, { recursive: true });
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	writeMetricRows(legacy, [metricRecord("t-legacy-1"), metricRecord("t-legacy-2")]);
	writeMetricRows(paths.metrics, [metricRecord("t-current-1")]);

	// 合并顺序：legacy 在前、current 在后，逐条与磁盘原文一致。
	const diskMerged = [...diskTaskIds(legacy), ...diskTaskIds(paths.metrics)].join(",");
	assert(hotTaskIds(readTaskMetrics, paths) === diskMerged, `合并口径应为 ${diskMerged}`);
	assert(hotTaskIds(readTaskMetrics, paths) === diskMerged, "热读第二遍必须仍与冷读一致");

	// 命中缓存期间向 legacy 追加：下一次读必须立刻可见（两份文件各自独立指纹）。
	appendFileSync(legacy, `${JSON.stringify(metricRecord("t-legacy-3"))}\n`, "utf8");
	assert(
		hotTaskIds(readTaskMetrics, paths) === "t-legacy-1,t-legacy-2,t-legacy-3,t-current-1",
		`legacy 追加后必须立刻可见，实际 ${hotTaskIds(readTaskMetrics, paths)}`,
	);

	// 读方就地改写上一轮返回对象：下一轮必须返回缓存原文。
	const first = readTaskMetrics(paths);
	assert(first[0].usage.input === 10 && first[0].codename === "阿岩", "首读字段应来自磁盘");
	first[0].usage.input = 999;
	first[0].codename = "tampered";
	const second = readTaskMetrics(paths);
	assert(second[0].usage.input === 10, `第二轮 usage 不得被写脏，实际 ${second[0].usage.input}`);
	assert(second[0].codename === "阿岩", `第二轮 codename 不得被写脏，实际 ${second[0].codename}`);
	assert(second[0] !== first[0] && second[0].usage !== first[0].usage, "命中缓存必须交付新对象，不得共享引用");

	// 替换记录（同 taskId 新内容）在正常刷新中可见，且不产生额外条目。
	writeMetricRows(paths.metrics, [metricRecord("t-current-2")]);
	assert(
		hotTaskIds(readTaskMetrics, paths) === "t-legacy-1,t-legacy-2,t-legacy-3,t-current-2",
		"替换后的 current 记录必须可见",
	);
	rmSync(dir, { recursive: true, force: true });
});

await check("metrics 去重：legacy 与 current 的同一轮记录只算一次，汇总用量不翻倍", async () => {
	const { legacyLogFile } = await load("project/paths.js");
	const { readTaskMetrics, summarizeTaskMetrics } = await load("workflow/metrics.js");
	const { dir, paths } = freshProject("metrics-dedupe");
	mkdirSync(paths.logs, { recursive: true });
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	const record = metricRecord("t-dupe");
	writeMetricRows(legacy, [record]);
	writeMetricRows(paths.metrics, [record]);
	const rows = readTaskMetrics(paths);
	assert(rows.length === 1, `同一轮记录跨旧/现文件应只读回一条：${JSON.stringify(rows)}`);
	const summary = summarizeTaskMetrics([...rows, { ...record, usage: { ...record.usage } }]);
	assert(summary.totalTasks === 1, `重复记录不得把任务数翻倍：${JSON.stringify(summary)}`);
	assert(summary.byRole[0]?.usage.total === 15, `重复记录不得把 token 翻倍：${JSON.stringify(summary.byRole)}`);
	assert(summary.totalWorkMs === 1000 && summary.parallelism === 1, `重复记录不得虚增活跃时长：${JSON.stringify(summary)}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("仓库地图：重写 map.md 走同目录临时文件 + rename，读者不会看到半截", async () => {
	const { writeRepoSkeleton } = await load("workflow/repo-map.js");
	const { dir, paths } = freshProject("repo-map-atomic");
	mkdirSync(join(dir, "src"), { recursive: true });
	const source = join(dir, "src", "a.ts");
	writeFileSync(source, "export const a = 1;\n", "utf8");
	const target = join(paths.root, "map.md");
	const first = writeRepoSkeleton(paths);
	assert(first === target && existsSync(target), `仓库地图应写到 ${target}`);
	const before = statSync(target).ino;
	writeFileSync(source, "export const a = 2;\n", "utf8");
	const second = writeRepoSkeleton(paths);
	assert(second === target, "重写后仍应返回同一路径");
	assert(statSync(target).ino !== before, "原地 writeFileSync 保持 inode；原子 replace 必须换 inode");
	assert(!existsSync(`${target}.${process.pid}.tmp`), "成功替换后不得残留临时文件");
	rmSync(dir, { recursive: true, force: true });
});

/**
 * 统计「被测代码对某个具体路径」的 `readFileSync` 次数，用来判定「命中缓存时没有真的重读文件」。
 *
 * 不能用进程级字节计数（Linux `/proc/self/io` 的 `rchar`）：那个计数按字节累计，任何无关读写、
 * 甚至行内容长度/数字位数的变化都会让差值为非零而假红。这里改用 token-trace 同一套做法：
 * 取 `node:fs` 的 default（CJS 命名空间对象可写）包一层同名方法，再用 `syncBuiltinESMExports()`
 * 把补丁同步回 ESM 命名导入绑定（编译产物走的是 ESM 绑定），只统计目标路径，其余原样放行。
 * 回调结束（含抛错）后在 finally 里还原原始方法并再次同步，绝不留全局副作用。
 */
const pristineReadFileSync = readFileSync;
const readFileSyncCalls = async (targets, run) => {
	const fs = (await import("node:fs")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	// 上一轮（含抛错）没还原干净就不允许继续往下跑，否则后续用例会静默测到错的东西。
	assert(fs.readFileSync === pristineReadFileSync, "进入统计前 fs.readFileSync 必须已是原始实现");
	const wanted = new Set(targets);
	const counts = new Map(targets.map((target) => [target, 0]));
	const original = fs.readFileSync;
	fs.readFileSync = (target, ...rest) => {
		const key = String(target);
		if (wanted.has(key)) counts.set(key, counts.get(key) + 1);
		return original.call(fs, target, ...rest);
	};
	syncBuiltinESMExports();
	try {
		await run();
	} finally {
		fs.readFileSync = original;
		syncBuiltinESMExports();
		// 还原失败会污染同进程后续所有用例，必须显式报错而不是静静带着补丁往下跑。
		assert(fs.readFileSync === pristineReadFileSync, "统计结束后必须把 fs.readFileSync 还原为原始实现");
	}
	return Object.fromEntries(counts);
};

await check("metrics 读取缓存：畸形 role 归一为 worker 且 role 不回写缓存，命中时零读取、指纹变化时必重读", async () => {
	const { load } = await import("./lib/context.mjs");
	const { appendTaskMetric, readTaskMetrics } = await load("workflow/metrics.js");

	const { dir, paths } = freshProject("metrics-cache-role-shape");
	mkdirSync(paths.logs, { recursive: true });
	// 合法行（version/taskId/member 都齐），但 role 写成对象：宝塔式畸形历史数据。
	// 若按 `as Role` 直接 cast，对象引用会进记录；一旦共享引用，读方改 `role.label` 就会把缓存写脏。
	const malformed = { ...metricRecord("t-role-obj"), role: { label: "worker" } };
	const good = { ...metricRecord("t-role-str"), role: "reviewer" };
	writeMetricRows(paths.metrics, [malformed, good]);

	const first = readTaskMetrics(paths);
	assert(first.length === 2 && first[0].taskId === "t-role-obj", `两条记录都应读出，实际 ${first.map((r) => r.taskId)}`);
	assert(first[0].role === "worker", `畸形 role 必须归一为 worker 字符串，实际 ${JSON.stringify(first[0].role)}`);
	assert(typeof first[0].role === "string", "role 必须是字符串，绝不能是外部对象引用");
	assert(first[1].role === "reviewer", "字符串 role 必须原样保留");

	// 读方把 role 改成对象并就地改字段：下一轮必须仍是归一后的原值。
	first[0].role = { label: "tampered" };
	first[1].role = "manager";
	const second = readTaskMetrics(paths);
	assert(typeof second[0].role === "string" && second[0].role === "worker", `第二轮 role 不得被写脏，实际 ${JSON.stringify(second[0].role)}`);
	assert(second[1].role === "reviewer", `第二轮字符串 role 不得被写脏，实际 ${second[1].role}`);
	// 再改一轮，第三轮仍干净；且每轮都是不同对象。
	second[0].role = { label: "tampered-again" };
	const third = readTaskMetrics(paths);
	assert(typeof third[0].role === "string" && third[0].role === "worker", "任意轮次改写都不得回写缓存");
	assert(third[0] !== second[0], "每轮必须交付新对象");

	// 正常记录与合并口径不受影响：legacy 仍在前。
	const { legacyLogFile } = await load("project/paths.js");
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	writeMetricRows(legacy, [metricRecord("t-legacy-role")]);
	assert(
		readTaskMetrics(paths).map((r) => r.taskId).join(",") === "t-legacy-role,t-role-obj,t-role-str",
		"合并顺序仍应是 legacy 在前、current 在后",
	);

	// 冷读 = 磁盘原文（role 归一后），逐字段与热读一致。
	assert(
		readTaskMetrics(paths).map((r) => `${r.taskId}:${r.role}`).join(",") ===
			"t-legacy-role:worker,t-role-obj:worker,t-role-str:reviewer",
		"冷读归一结果必须与热读一致",
	);

	// 「缓存复用」断言：命中时只 stat 取指纹 + 交付，不得真的把文件读进内存（读次数为 0）。
	// 按目标路径统计 fs 读取次数，而不是照着进程级字节计数：计数按字节累计，命中窗口里只要有
	// 任何无关读写（甚至同一份数据的行长度/数字位数变化）就会让差值为非零而假红；
	// 耗时阈值在单测里同样不可靠。缓存被禁用（每次都重读）时这条必红。
	const noise = join(dir, "noise.txt");
	const hitReads = await readFileSyncCalls([paths.metrics], () => {
		const hit = readTaskMetrics(paths);
		assert(hit.length === 3, "命中路径仍应返回 3 条");
		// 反假红：命中窗口里故意做两次长度不同的无关读写，旧 rchar 断言会因此漂移，
		// 按目标路径计数则完全不受影响。
		writeFileSync(noise, "x");
		readFileSync(noise, "utf8");
		writeFileSync(noise, "x".repeat(4096));
		readFileSync(noise, "utf8");
	});
	assert(
		hitReads[paths.metrics] === 0,
		`指纹未变时命中缓存不得重读文件，实际读 ${hitReads[paths.metrics]} 次：${paths.metrics}`,
	);
	// 反向验证：文件指纹真变了（追加一行）就必须重新读取，而不是继续交旧结果。
	appendTaskMetric(paths, metricRecord("t-append-fresh"));
	const missReads = await readFileSyncCalls([paths.metrics], () => {
		readTaskMetrics(paths);
	});
	assert(missReads[paths.metrics] >= 1, `指纹变化时必须重读文件，实际读 ${missReads[paths.metrics]} 次`);
	// 计数窗口结束后补丁必须已拆：此刻的读走的是原始实现，计数与上一轮无关。
	assert(readFileSync === pristineReadFileSync, "两轮统计过后 readFileSync 应已回到原始实现");
	rmSync(dir, { recursive: true, force: true });
});

await check("metrics 读取缓存：5 万条以上记录冷热读都不抛 RangeError，且热读等于冷读", async () => {
	const { load } = await import("./lib/context.mjs");
	const { readTaskMetrics } = await load("workflow/metrics.js");

	const { dir, paths } = freshProject("metrics-cache-huge");
	mkdirSync(paths.logs, { recursive: true });
	const ROWS = 60_000;
	const lines = [];
	for (let i = 0; i < ROWS; i += 1) lines.push(JSON.stringify(metricRecord(`t-${i}`)));
	writeFileSync(paths.metrics, `${lines.join("\n")}\n`, "utf8");

	const cold = readTaskMetrics(paths);
	assert(cold.length === ROWS, `冷读条数应为 ${ROWS}，实际 ${cold.length}`);
	assert(cold[ROWS - 1].taskId === `t-${ROWS - 1}`, "冷读必须读到末条");
	const hot = readTaskMetrics(paths);
	assert(hot.length === ROWS, `缓存命中条数应为 ${ROWS}，实际 ${hot.length}`);
	assert(hot[ROWS - 1].taskId === `t-${ROWS - 1}`, "缓存命中必须读到末条");
	assert(hot[0] !== cold[0], "缓存命中必须交付独立对象");
	rmSync(dir, { recursive: true, force: true });
});

await check("锁等待：跨进程持锁期间 busy timeout 必须等待并在释放后成功，默认 0 仍由 errcode 5/6 转 ProjectBusyError（R-31）", async () => {
	const { spawn } = await import("node:child_process");
	const { DatabaseSync } = await import("node:sqlite");
	const { acquireProjectLock, ProjectBusyError } = await load("project/lock.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-timeout-"));
	const lockFile = join(dir, "wait.sqlite");
	const ready = join(dir, "ready");
	const childScript = [
		'import { writeFileSync } from "node:fs";',
		'import { pathToFileURL } from "node:url";',
		'const { acquireProjectLock } = await import(pathToFileURL(`${process.argv[1]}/project/lock.js`).href);',
		'const release = acquireProjectLock(process.argv[2], "exclusive");',
		'writeFileSync(process.argv[3], "1");',
		'await new Promise((resolve) => setTimeout(resolve, 2500));',
		"release();",
	].join("\n");
	const child = spawn(process.execPath, ["--input-type=module", "-e", childScript, buildDir, lockFile, ready], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	try {
		const start = Date.now();
		while (!existsSync(ready) && Date.now() - start < 5000) await new Promise((resolve) => setTimeout(resolve, 20));
		assert(existsSync(ready), "持锁子进程应先拿到排他锁再通知父进程");

		// 0ms：裸 SQLite 的 SQLITE_BUSY/SQLITE_LOCKED（errcode 5/6）经 acquireProjectLock 转成 ProjectBusyError。
		const raw = new DatabaseSync(lockFile);
		let rawCode;
		try {
			raw.exec("PRAGMA busy_timeout = 0");
			raw.exec("BEGIN EXCLUSIVE");
		} catch (error) {
			rawCode = error.errcode & 0xff;
		} finally {
			raw.close();
		}
		assert(rawCode === 5 || rawCode === 6, `裸 SQLite 抢锁失败应报 errcode 5/6，实际 ${rawCode}`);
		let busy;
		try {
			acquireProjectLock(lockFile, "exclusive");
		} catch (error) {
			busy = error;
		}
		assert(busy instanceof ProjectBusyError, `默认 timeoutMs=0 应立即抛 ProjectBusyError，实际 ${busy}`);

		// 正数：等待期间不能报错，持锁方释放后必须拿到；两种实现（Node 24 的 timeout 选项 / PRAGMA）都成立。
		const waitedAt = Date.now();
		const release = acquireProjectLock(lockFile, "exclusive", 4000);
		const waited = Date.now() - waitedAt;
		assert(waited >= 500, `持锁方占用期间应真等待，实际 ${waited}ms`);
		release();
	} finally {
		child.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("锁不可用：ENOENT/EEXIST/ENOTDIR 与只读目录(SQLITE_CANTOPEN) 都必须映射成可读文案，不吐原始 syscall/SQLite 文本", async () => {
	const { acquireProjectLock, LockUnavailableError, ProjectBusyError } = await load("project/lock.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-unavailable-"));
	const readOnlyDir = join(dir, "readonly");
	const grab = (lockPath) => {
		try {
			acquireProjectLock(lockPath, "exclusive");
			return undefined;
		} catch (error) {
			return error;
		}
	};
	const expect = (error, code, lockPath) => {
		assert(error instanceof LockUnavailableError, `${code} 必须抛 LockUnavailableError，实际：${error}`);
		assert(!(error instanceof ProjectBusyError), `${code} 不能被误报成「另一个进程正在使用」`);
		assert(error.message.includes(code), `必须点名 ${code}：${error.message}`);
		assert(error.message.includes(lockPath), `必须点名锁路径：${error.message}`);
		assert(!/mkdir '|file already exists|unable to open database file/i.test(error.message), `不得把原始 syscall/SQLite 文本当错误信息：${error.message}`);
	};
	try {
		// ENOENT：锁目录是悬空符号链接（目标已被删除），建目录阶段就失败。
		const dangling = join(dir, "dangling");
		symlinkSync(join(dir, "gone-target"), dangling);
		const danglingLock = join(dangling, "state.sqlite");
		expect(grab(danglingLock), "ENOENT", danglingLock);

		// EEXIST：锁目录的父级已被普通文件占位（递归 mkdir 直接读到 EEXIST）。
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a dir\n");
		const occupiedLock = join(blocker, "state.sqlite");
		expect(grab(occupiedLock), "EEXIST", occupiedLock);

		// ENOTDIR：中间某级父目录不是目录。
		const notDirLock = join(blocker, "sub", "state.sqlite");
		expect(grab(notDirLock), "ENOTDIR", notDirLock);

		// SQLITE_CANTOPEN(14)：锁目录存在但不可写（0555），打开锁文件时 SQLite 只报裸文本。
		mkdirSync(readOnlyDir, { recursive: true });
		chmodSync(readOnlyDir, 0o555);
		const unopenableLock = join(readOnlyDir, "state.sqlite");
		const cantOpen = grab(unopenableLock);
		assert(cantOpen instanceof LockUnavailableError, `不可写锁目录必须抛 LockUnavailableError，实际：${cantOpen}`);
		assert(cantOpen.message.includes("SQLITE_CANTOPEN"), `应点名 SQLITE_CANTOPEN：${cantOpen.message}`);
		assert(cantOpen.message.includes(unopenableLock), `必须点名锁路径：${cantOpen.message}`);
		assert(
			!/unable to open database file/i.test(cantOpen.message),
			`不得把裸 SQLite 文本当错误信息：${cantOpen.message}`,
		);
	} finally {
		if (existsSync(readOnlyDir)) chmodSync(readOnlyDir, 0o755);
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("锁不可用：SQLITE_READONLY(errcode 8) 与未知错误码的映射边界（合成错误码）", async () => {
	const { describeLockUnavailable, LockUnavailableError } = await load("project/lock.js");
	const lockFile = "/x/state.sqlite";
	// 合成 SQLite 在只读锁文件/只读挂载上写进 journal 时的真实错误对象（Node sqlite 的 code/errcode 形状）。
	const readonlyError = Object.assign(new Error("attempt to write a readonly database"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 8,
	});
	assert(
		readonlyError.message === "attempt to write a readonly database",
		"前置：合成错误必须就是 SQLite 的裸文本（旧码会把它原样交给用户）",
	);
	const mapped = describeLockUnavailable(lockFile, readonlyError);
	assert(mapped instanceof LockUnavailableError, `SQLITE_READONLY 必须映射成 LockUnavailableError，实际：${mapped}`);
	assert(mapped.message.includes("SQLITE_READONLY") && mapped.message.includes(lockFile), `必须点名 SQLITE_READONLY 与锁路径：${mapped.message}`);
	assert(
		!/attempt to write a readonly database/i.test(mapped.message),
		`不得把裸 SQLite 文本当错误信息：${mapped.message}`,
	);
	// 认不出的错误原样放过：未知故障不掩盖，抢锁失败（errcode 5/6 = SQLITE_BUSY/LOCKED）绝不能算「锁不可用」。
	assert(describeLockUnavailable(lockFile, { code: "EWEIRD" }) === undefined, "未知 code 必须返回 undefined");
	assert(describeLockUnavailable(lockFile, { errcode: 5 }) === undefined, "errcode 5 是抢锁失败，不能算锁不可用");
	assert(describeLockUnavailable(lockFile, { errcode: 6 }) === undefined, "errcode 6 是抢锁失败，不能算锁不可用");
	assert(describeLockUnavailable(lockFile, {} ) === undefined, "无 code/errcode 必须原样放过");
});

await check("多团队：目录、独立日志、锁与 clear/delete 严格隔离", async () => {
	const { load } = await import("./lib/context.mjs");
	const {
		stewardPaths,
		createTeamDir,
		listTeamNames,
		readActiveTeam,
		writeActiveTeam,
		wipeStewardState,
		deleteTeamState,
		normalizeTeamName,
	} = await load("project/paths.js");
	const { ensureDirs, saveTeam, loadTeam } = await load("team/team.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-multiteam-"));
	try {
		const defPaths = stewardPaths(dir, "default");
		ensureDirs(defPaths);
		saveTeam(defPaths, {
			...loadTeam(defPaths),
			members: { w0: { name: "w0", codename: "老默", role: "worker", department: "", hiredAt: "", sessionFile: "" } },
		});
		writeFileSync(defPaths.tokenTrace, '{"default":1}\n', "utf8");
		writeFileSync(defPaths.metrics, '{"default":1}\n', "utf8");

		const alphaPaths = createTeamDir(dir, "alpha");
		const betaPaths = createTeamDir(dir, "beta");
		ensureDirs(alphaPaths);
		ensureDirs(betaPaths);
		saveTeam(alphaPaths, {
			...loadTeam(alphaPaths),
			members: { w1: { name: "w1", codename: "小满", role: "worker", department: "", hiredAt: "", sessionFile: "" } },
		});
		writeFileSync(alphaPaths.tokenTrace, '{"alpha":1}\n', "utf8");
		writeFileSync(betaPaths.tokenTrace, '{"beta":1}\n', "utf8");

		assert(alphaPaths.logs !== defPaths.logs && alphaPaths.logs !== betaPaths.logs, "各团队 logs 目录必须独立");
		assert(alphaPaths.locks !== defPaths.locks && alphaPaths.locks !== betaPaths.locks, "各团队锁目录必须独立");
		assert(JSON.stringify(listTeamNames(dir)) === JSON.stringify(["default", "alpha", "beta"]), "listTeamNames 应列出 default 与所有命名团队");

		writeActiveTeam(dir, "beta");
		assert(readActiveTeam(dir) === "beta", "active-team 指针应持久化");

		// 清空 default 时不得误删 alpha / beta 及各自日志。
		wipeStewardState(dir, "default");
		assert(!existsSync(defPaths.tokenTrace) && !existsSync(defPaths.team), "clear default 应清除 default 的花名册与日志");
		assert(readFileSync(alphaPaths.tokenTrace, "utf8").includes("alpha"), "clear default 绝不能影响 alpha 日志");
		assert(readFileSync(betaPaths.tokenTrace, "utf8").includes("beta"), "clear default 绝不能影响 beta 日志");
		assert(readActiveTeam(dir) === "beta", "clear default 不应破坏 active-team 指针");

		// 清空 alpha 仅清空 alpha 内容，保留 alpha 团队目录且不动 beta。
		wipeStewardState(dir, "alpha");
		assert(existsSync(alphaPaths.root) && !existsSync(alphaPaths.tokenTrace), "clear alpha 应清空其日志并保留空团队目录");
		assert(readFileSync(betaPaths.tokenTrace, "utf8").includes("beta"), "clear alpha 不得影响 beta");

		// 删除当前激活的 beta 应移除目录并将 active-team 回退到 default；saveTeam 落下的常驻锁必须留下。
		deleteTeamState(dir, "beta");
		assert(!existsSync(betaPaths.root), "deleteTeamState 应彻底移除 beta 目录");
		assert(existsSync(join(betaPaths.locks, "state.sqlite")), "常驻 state.sqlite 不得随团队删除被删（同名重建会换 inode 并发双持锁）");
		assert(existsSync(join(alphaPaths.locks, "state.sqlite")), "删除 beta 不得回收其他团队的锁文件");
		assert(readActiveTeam(dir) === "default", "删除当前激活团队后 active-team 应回退 default");

		// 禁止删除 default 与非法团队名。
		let rejectedDefault = false;
		try {
			deleteTeamState(dir, "default");
		} catch {
			rejectedDefault = true;
		}
		assert(rejectedDefault, "必须拒绝删除内置 default 团队");
		let rejectedBad = false;
		try {
			normalizeTeamName("../evil");
		} catch {
			rejectedBad = true;
		}
		assert(rejectedBad, "必须拒绝路径穿越团队名");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("多团队：deleteTeamState 不碰锁目录（常驻锁与旁路锁字节/inode 均不变）", async () => {
	const { load } = await import("./lib/context.mjs");
	const { createTeamDir, deleteTeamState, readActiveTeam, writeActiveTeam } = await load("project/paths.js");
	const { withStateLock, withWorktreeLockRegistry } = await load("project/lock.js");
	const { ensureDirs } = await load("team/team.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-team-locks-"));
	try {
		const alphaPaths = createTeamDir(dir, "alpha");
		const betaPaths = createTeamDir(dir, "beta");
		ensureDirs(alphaPaths);
		ensureDirs(betaPaths);
		const inodeOf = (path) => statSync(path).ino;

		// 真实持一次锁，让常驻 state.sqlite / worktree-locks.sqlite 落盘（不是凭空建的空目录）。
		withStateLock(alphaPaths, () => {});
		withStateLock(betaPaths, () => {});
		const stateLock = join(betaPaths.locks, "state.sqlite");
		const registry = join(betaPaths.locks, "worktree-locks.sqlite");
		withWorktreeLockRegistry(join(betaPaths.locks, "worktree-seed.sqlite"), () => {});
		// 旁路锁：注册表之外的逐树锁与单文件锁（包括 sqlite 附属文件）都不属于团队状态，删除团队不得碰。
		const history = join(betaPaths.locks, "task-history.sqlite");
		const perWorktree = join(betaPaths.locks, "worktree-abc.sqlite");
		const journal = `${perWorktree}-journal`;
		writeFileSync(history, "history-bytes", "utf8");
		writeFileSync(perWorktree, "worktree-lock-bytes", "utf8");
		writeFileSync(journal, "journal-bytes", "utf8");
		const snap = (path) => ({ inode: inodeOf(path), data: readFileSync(path, "utf8") });
		const watched = { stateLock, registry, history, perWorktree, journal, alpha: join(alphaPaths.locks, "state.sqlite") };
		const before = Object.fromEntries(Object.entries(watched).map(([key, path]) => [key, snap(path)]));

		writeActiveTeam(dir, "beta");
		deleteTeamState(dir, "beta");
		assert(!existsSync(betaPaths.root), "deleteTeamState 必须移除团队状态目录");
		// 锁目录整体保留：常驻锁、旁路锁、附属文件一律不得删除（也不得换 inode）。
		for (const [key, path] of Object.entries(watched)) {
			assert(existsSync(path), `删除团队不得删除锁文件（${key}：${path}）`);
			const now = snap(path);
			assert(now.inode === before[key].inode, `锁文件 inode 不得变化（${key}：${before[key].inode} → ${now.inode}）`);
			assert(now.data === before[key].data, `锁文件字节不得变化（${key}）`);
		}
		assert(readActiveTeam(dir) === "default", "删除当前激活团队后 active-team 应回退 default");

		// 同名团队重建：目录新、常驻锁仍是同一文件（同 inode），持锁照常，不会出现双 inode 并发。
		const betaAgain = createTeamDir(dir, "beta");
		assert(betaAgain.locks === betaPaths.locks, "同名重建必须回到同一锁目录");
		assert(inodeOf(stateLock) === before.stateLock.inode, "同名重建必须复用同一常驻锁文件（inode 不变）");
		withStateLock(betaAgain, () => {});
		withWorktreeLockRegistry(join(betaAgain.locks, "worktree-new.sqlite"), () => {});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("多团队：三层配置继承（全局 → 项目 → 团队）与 PI_STEWARD_TEAM 隔离", async () => {
	const { load } = await import("./lib/context.mjs");
	const { stewardPaths, createTeamDir, writeActiveTeam } = await load("project/paths.js");
	const { loadConfig } = await load("project/config.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-multiteam-cfg-"));
	const globalDir = mkdtempSync(join(tmpdir(), "steward-multiteam-global-"));
	const globalFile = join(globalDir, "config.json");
	const prevEnv = process.env.PI_STEWARD_TEAM;
	try {
		writeFileSync(
			globalFile,
			JSON.stringify({ rackSize: 3, bossDelivery: "queue", roleModels: { worker: "g-worker", reviewer: "g-rev", planner: "g-plan", manager: "g-manager" }, roleThinking: { worker: "medium", reviewer: "high", manager: "high" } }),
			"utf8",
		);
		const defPaths = stewardPaths(dir, "default");
		mkdirSync(join(dir, ".pi/steward"), { recursive: true });
		writeFileSync(
			defPaths.projectConfig,
			JSON.stringify({ bossDelivery: "steer", roleModels: { worker: "p-worker", planner: false, manager: "" }, roleThinking: { worker: "medum", manager: null } }),
			"utf8",
		);
		const fastPaths = createTeamDir(dir, "fast");
		writeFileSync(
			fastPaths.config,
			JSON.stringify({ roleModels: { worker: "t-worker", manager: false }, roleThinking: { worker: "bogus", manager: "bogus" }, maxTeamSize: 12 }),
			"utf8",
		);

		const defCfg = loadConfig(defPaths, globalFile);
		const fastCfg = loadConfig(fastPaths, globalFile);
		assert(
			defCfg.rackSize === 3 &&
				defCfg.bossDelivery === "steer" &&
				defCfg.roleModels?.worker === "p-worker" &&
				defCfg.roleModels?.reviewer === "g-rev" &&
				defCfg.roleModels?.planner === "g-plan" &&
				defCfg.roleThinking?.worker === "medium" &&
				defCfg.roleThinking?.reviewer === "high" &&
				!defCfg.roleModels?.manager &&
				!defCfg.roleThinking?.manager,
			`default 团队应合并全局+项目配置，非法项目值回退全局：${JSON.stringify(defCfg)}`,
		);
		assert(
			fastCfg.rackSize === 3 &&
				fastCfg.bossDelivery === "steer" &&
				fastCfg.maxTeamSize === 12 &&
				fastCfg.roleModels?.worker === "t-worker" &&
				fastCfg.roleModels?.reviewer === "g-rev" &&
				fastCfg.roleModels?.planner === "g-plan" &&
				fastCfg.roleThinking?.worker === "medium" &&
				fastCfg.roleThinking?.reviewer === "high" &&
				!fastCfg.roleModels?.manager &&
				!fastCfg.roleThinking?.manager,
			`命名团队应按 全局→项目→团队 三层继承，非法团队值回退上级：${JSON.stringify(fastCfg)}`,
		);

		writeActiveTeam(dir, "default");
		process.env.PI_STEWARD_TEAM = "fast";
		assert(stewardPaths(dir).teamName === "fast", "PI_STEWARD_TEAM 应覆盖 active-team 指针");
		assert(stewardPaths(dir, "default").teamName === "default", "显式 teamName 应优先于环境变量");
	} finally {
		if (prevEnv === undefined) delete process.env.PI_STEWARD_TEAM;
		else process.env.PI_STEWARD_TEAM = prevEnv;
		rmSync(dir, { recursive: true, force: true });
		rmSync(globalDir, { recursive: true, force: true });
	}
});

await check("多团队：worktree 目录、分支前缀与清理按团队隔离互不干扰", async () => {
	const { load, freshRepo } = await import("./lib/context.mjs");
	const { createTeamDir, wipeStewardState, worktreeArtifacts } = await load("project/paths.js");
	const { createWorktree, loadWorktrees, removeWorktree, worktreeBranch } = await load("workflow/worktree.js");
	const { isIsolatedWorktreeDir } = await load("rack/worktree-guard.js");

	const repo = freshRepo("multiteam-wt", true);
	createTeamDir(repo, "alpha");
	const recDef = createWorktree({ root: repo, taskId: "t-same", teamName: "default" });
	const recAlpha = createWorktree({ root: repo, taskId: "t-same", teamName: "alpha" });

	assert(recDef.branch === "steward/t-same", `default 分支应保持 steward/t-same：${recDef.branch}`);
	assert(recAlpha.branch === worktreeBranch("t-same", "alpha") && recAlpha.branch === "steward-team/alpha/t-same", `alpha 分支应带团队隔离前缀：${recAlpha.branch}`);
	assert(recDef.path !== recAlpha.path && recAlpha.path.includes("/teams/alpha/worktrees/"), `alpha worktree 路径应独立：${recAlpha.path}`);
	assert(isIsolatedWorktreeDir(recAlpha.path), "worktree-guard 必须识别命名团队下的 worktree 目录");

	assert(loadWorktrees(repo, "default").length === 1 && loadWorktrees(repo, "default")[0].branch === recDef.branch, "default 视图只见 default worktree");
	assert(loadWorktrees(repo, "alpha").length === 1 && loadWorktrees(repo, "alpha")[0].branch === recAlpha.branch, "alpha 视图只见 alpha worktree");

	// 移除 default 的 worktree 后清空 default，不得被 alpha 的 worktree 阻塞，也不得误删 alpha。
	assert(removeWorktree(recDef, { force: true }).ok, "应能移除 default worktree");
	assert(worktreeArtifacts(repo, "default").length === 0 && worktreeArtifacts(repo, "alpha").length > 0, "worktreeArtifacts 应按团队独立统计");
	wipeStewardState(repo, "default");
	assert(existsSync(recAlpha.path), "clear default 后 alpha 的 worktree 必须完好保留");
	assert(removeWorktree(recAlpha, { force: true, teamName: "alpha" }).ok, "清理 alpha worktree");
});

await check("多团队：仅用户可通过 /steward team 切换，对 Boss 透明且各团队独立记录 token-trace", async () => {
	const { execFileSync } = await import("node:child_process");
	const { load, root } = await import("./lib/context.mjs");
	const { default: registerSteward } = await load("extension/steward.js");
	const { buildBossPrompt } = await load("prompts/boss.js");
	const { stewardPaths, readActiveTeam } = await load("project/paths.js");
	const { StewardPanel } = await load("tui/ui.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-multiteam-ext-"));
	const prevEnv = process.env.PI_STEWARD_TEAM;
	delete process.env.PI_STEWARD_TEAM;
	const commands = new Map();
	const tools = [];
	const handlers = new Map();
	const sentUserMessages = [];
	const pi = {
		registerCommand: (name, def) => commands.set(name, def),
		registerTool: (def) => tools.push(def),
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		sendUserMessage: (text) => sentUserMessages.push(text),
		appendEntry: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools: () => {},
	};
	const notices = [];
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (text, level) => notices.push({ text, level }),
			confirm: async () => true,
			getEditorComponent: () => () => ({}),
			setEditorComponent: () => {},
			setWidget: () => {},
			theme: { fg: (_c, t) => t, bold: (t) => t },
		},
		sessionManager: {
			getSessionId: () => "sess-mt-1",
			getSessionFile: () => join(dir, "boss-session.jsonl"),
			getEntries: () => [],
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
	};

	try {
		registerSteward(pi);
		// 1) Boss 工具集中不得出现多团队管理工具（对 Boss 透明）。
		assert(
			!tools.some((t) => /team/i.test(t.name)),
			`Boss 工具集不应暴露任何多团队切换/管理接口：${tools.map((t) => t.name).join(", ")}`,
		);

		const cmd = commands.get("steward");
		assert(cmd, "应注册 /steward 命令");

		// 2) 创建并切换到命名团队 perf。
		await cmd.handler("team create perf", ctx);
		assert(readActiveTeam(dir) === "perf", "创建后应自动切换到 perf 并更新 active-team");
		assert(sentUserMessages.length === 0, "切换团队绝不向 Boss 对话注入系统消息");

		// 3) Boss 提示词与动态状态块均不含 perf 或多团队字样。
		const perfPaths = stewardPaths(dir, "perf");
		const bossPrompt = buildBossPrompt(perfPaths);
		assert(!bossPrompt.includes("perf") && !bossPrompt.includes("teams/"), "Boss 系统提示词应对团队名透明");
		const ctxResult = handlers.get("context_with_system")?.[0]?.({ messages: [{ role: "user", content: "hi" }] }, ctx);
		assert(!JSON.stringify(ctxResult ?? "").includes("perf"), "动态状态块不应向 Boss 暴露团队名");

		// 4) 用户侧 TUI 状态条展示 [perf]，default 团队不展示标签。
		const theme = { fg: (_c, t) => t, bold: (t) => t };
		const perfPanel = new StewardPanel({ lines: () => [], focus: undefined, currentTask: undefined, paths: { teamName: "perf" } }, theme);
		const defPanel = new StewardPanel({ lines: () => [], focus: undefined, currentTask: undefined, paths: { teamName: "default" } }, theme);
		assert(perfPanel.render(100).join("\n").includes("steward [perf]"), "非默认团队在用户状态条应显示 [perf]");
		assert(!defPanel.render(100).join("\n").includes("[default]"), "默认团队状态条保持原样不加 [default]");

		// 5) analyze-tokens --team 应读取指定团队独立日志。
		mkdirSync(perfPaths.logs, { recursive: true });
		writeFileSync(
			perfPaths.tokenTrace,
			`${JSON.stringify({
				version: 1,
				ts: Date.now(),
				kind: "turn",
				agent: { name: "w1", codename: "小满", role: "worker", department: "" },
				usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350, cost: 0.01 },
				action: { toolCalls: [], textChars: 20 },
			})}\n`,
			"utf8",
		);
		const reportJson = execFileSync(
			process.execPath,
			[join(root, "scripts/analyze-tokens.mjs"), "--cwd", dir, "--team", "perf", "--json"],
			{ cwd: root, encoding: "utf8" },
		);
		const parsed = JSON.parse(reportJson);
		assert(parsed.summary.totals.records === 1 && parsed.source.includes("/teams/perf/logs/token-trace.jsonl"), `analyze-tokens --team perf 应读取 perf 独立日志：${reportJson}`);

		// 6) 删除当前团队 perf 自动切回 default。
		await cmd.handler("team delete perf", ctx);
		assert(readActiveTeam(dir) === "default" && !existsSync(perfPaths.root), "删除当前团队后应切回 default 并移除目录");

		// 清理扩展停机。
		for (const fn of handlers.get("session_shutdown") ?? []) await fn({ reason: "exit" }, ctx);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_STEWARD_TEAM;
		else process.env.PI_STEWARD_TEAM = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("多团队：team delete --force 只清目标团队的隔离目录与分支，不波及其他团队", async () => {
	const { load, freshRepo } = await import("./lib/context.mjs");
	const { createTeamDir } = await load("project/paths.js");
	const { createWorktree, git } = await load("workflow/worktree.js");

	const dir = freshRepo("multiteam-delete-force", true);
	createTeamDir(dir, "alpha");
	createTeamDir(dir, "beta");
	const alphaRec = createWorktree({ root: dir, taskId: "t-shared", teamName: "alpha" });
	const betaRec = createWorktree({ root: dir, taskId: "t-shared", teamName: "beta" });
	const hasBranch = (branch) => git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
	const notes = [];
	const commands = new Map();
	const registerSteward = (await load("extension/steward.js")).default;
	const pi = {
		registerCommand: (name, def) => commands.set(name, def),
		registerTool: () => {},
		on: () => {},
	};
	registerSteward(pi);
	const cmd = commands.get("steward");
	const ctx = { cwd: dir, ui: { notify: (msg) => notes.push(msg), confirm: async () => true } };
	try {
		// 先切到 alpha，再删 beta（非当前团队）：走 commands.ts 的逐条 removeWorktree 分支。
		await cmd.handler("team use alpha", ctx);
		notes.length = 0;
		await cmd.handler("team delete beta --force", ctx);
		assert(!existsSync(join(dir, ".pi/steward/teams/beta")), `beta 团队目录应被删除：${notes.join(" | ")}`);
		assert(existsSync(alphaRec.path) && hasBranch(alphaRec.branch), "删除 beta 绝不能波及 alpha 的隔离目录与分支");
		assert(!existsSync(betaRec.path) && !hasBranch(betaRec.branch), `beta 的隔离目录与分支应一并清理：${notes.join(" | ")}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("锁加固：worktree-locks 注册表持久化防 POSIX 竞态、createWorktree 索引失败回滚、fire 交接簿异常不丢内存清理", async () => {
	const { load, freshRepo, hireMembers, saveTeam, loadTeam, ensureDirs, runtimeModule } = await import("./lib/context.mjs");
	const { stewardPaths } = await load("project/paths.js");
	const { acquireWorktreeLock, removeHeldLockFile, createWorktree, worktreeLockFile, git } = await load("workflow/worktree.js");
	const { spawn } = await import("node:child_process");

	// 1) worktree-locks.sqlite 序列化保护：回收单个 worktree-*.sqlite 后，常驻注册表锁文件保留
	const dir1 = mkdtempSync(join(tmpdir(), "steward-wt-reg-"));
	try {
		const paths = stewardPaths(dir1);
		const lockPath = worktreeLockFile(dir1, "t-reg-1");
		const release = acquireWorktreeLock(lockPath, "exclusive");
		assert(existsSync(join(paths.locks, "worktree-locks.sqlite")), "应创建常驻 worktree-locks.sqlite 注册表锁");
		assert(removeHeldLockFile(lockPath, release), "受注册表锁保护的 removeHeldLockFile 应回收无主任务锁");
		assert(!existsSync(lockPath), "目标 worktree-*.sqlite 应已清理");
		assert(existsSync(join(paths.locks, "worktree-locks.sqlite")), "常驻注册表锁文件本身绝不能被删除");
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// 2) createWorktree 写索引撞锁失败时自动回滚刚建出的 checkout 与分支（不永久污染 taskId）
	const dir2 = freshRepo("wt-rollback-busy", true);
	let holder;
	try {
		const paths2 = stewardPaths(dir2);
		mkdirSync(paths2.locks, { recursive: true });
		const stateLock = join(paths2.locks, "state.sqlite");
		holder = spawn(process.execPath, [
			"-e",
			`import { DatabaseSync } from "node:sqlite";
			const db = new DatabaseSync(${JSON.stringify(stateLock)});
			db.exec("BEGIN EXCLUSIVE");
			process.stdout.write("LOCKED\\n");
			setInterval(() => {}, 10000);`,
		], { stdio: ["ignore", "pipe", "pipe"] });
		await new Promise((resolve, reject) => {
			holder.stdout.on("data", (chunk) => { if (String(chunk).includes("LOCKED")) resolve(); });
			holder.on("error", reject);
		});

		let createErr;
		try {
			createWorktree({ root: dir2, taskId: "t-rollback-1" });
		} catch (error) {
			createErr = error;
		}
		assert(createErr, "state.sqlite 被占时 createWorktree 应抛错");
		assert(
			!git(dir2, ["show-ref", "--verify", "--quiet", "refs/heads/steward/t-rollback-1"]).ok,
			"写索引失败后必须回滚刚建出的孤儿分支",
		);
		assert(!existsSync(join(paths2.root, "worktrees", "t-rollback-1")), "写索引失败后必须回滚刚建出的 checkout 目录");
		holder.kill("SIGKILL");
		holder = undefined;
		// 释放锁后同 taskId 应可重新正常创建（未被污染）
		const rec = createWorktree({ root: dir2, taskId: "t-rollback-1" });
		assert(existsSync(rec.path), "释放锁后同 taskId 应能正常建 worktree");
	} finally {
		holder?.kill("SIGKILL");
		rmSync(dir2, { recursive: true, force: true });
	}

	// 3) fire() 在花名册提交后，即使 vacateDepartment 失败也不得谎报失败或跳过内存清理
	const dir3 = mkdtempSync(join(tmpdir(), "steward-fire-vacate-"));
	try {
		const paths3 = stewardPaths(dir3);
		ensureDirs(paths3);
		const team = loadTeam(paths3);
		hireMembers(team, paths3, [
			{ name: "m1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "w1", codename: "阿一", role: "worker", department: "eng" },
		], hireMembers);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths3, team);
		// 把 handover.json 占成目录，模拟 vacateDepartment 写盘/撞锁异常
		mkdirSync(join(paths3.root, "handover.json"), { recursive: true });

		const forgotten = [];
		const rt = new runtimeModule.StewardRuntime({ cwd: dir3, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.forget = (name) => { forgotten.push(name); };
		try {
			const res = await rt.fire(["m1"]);
			assert(res.ok, `花名册已提交后，vacateDepartment 失败不得谎报失败：${res.message}`);
			assert(res.message.includes("交接簿登记"), `应附带交接簿告警：${res.message}`);
			assert(forgotten.includes("m1"), "仍必须完成 pool.forget 等内存清理");
			assert(!loadTeam(paths3).members.m1, "m1 应已从花名册移除");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir3, { recursive: true, force: true });
	}
});

await check("子目录启动（cwd ≠ repoRoot）：worktree 与索引锚定 cwd，worktreeArtifacts 兼容拦截仓库根遗留且隔离兄弟子包", async () => {
	const { load, freshRepo } = await import("./lib/context.mjs");
	const { worktreeArtifacts, wipeStewardState, deleteTeamState, createTeamDir } = await load("project/paths.js");
	const { createWorktree, loadWorktrees, removeWorktree } = await load("workflow/worktree.js");

	const repo = freshRepo("monorepo-subdir", true);
	const pkgA = join(repo, "packages", "app-a");
	const pkgB = join(repo, "packages", "app-b");
	mkdirSync(pkgA, { recursive: true });
	mkdirSync(pkgB, { recursive: true });
	try {
		// 1) 在子目录 pkgA 创建 worktree：checkout 与索引锚定在 pkgA/.pi/steward/，git root 仍为 repo
		const recA = createWorktree({ root: pkgA, taskId: "t-pkg-a" });
		assert(recA.root === repo, `record.root 应为 git 仓根：${recA.root}`);
		assert(recA.stateRoot === pkgA && recA.path.startsWith(join(pkgA, ".pi", "steward")), `worktree 应锚定在子目录 cwd：${recA.path}`);
		assert(loadWorktrees(pkgA).some((r) => r.taskId === "t-pkg-a"), "loadWorktrees(pkgA) 应看到 pkgA 的 worktree");
		assert(worktreeArtifacts(pkgA).length > 0, "worktreeArtifacts(pkgA) 应命中未清理 worktree");
		assert(worktreeArtifacts(pkgB).length === 0, "兄弟子包 pkgB 不应误见 pkgA 的 worktree");

		// wipeStewardState(pkgA) 必须被未处理 worktree 拦住
		let blockedA = false;
		try {
			wipeStewardState(pkgA);
		} catch (err) {
			blockedA = String(err.message).includes("worktree");
		}
		assert(blockedA, "子目录 wipeStewardState 必须拦截本子目录未处理 worktree");

		// 2) 兼容历史：若仓根 repo/.pi/steward/teams/legacy 下留有未合并 worktree，在子目录 pkgB 执行 deleteTeamState("legacy") 同样被拦
		createTeamDir(pkgB, "legacy");
		const recRootLegacy = createWorktree({ root: repo, taskId: "t-root-legacy", teamName: "legacy" });
		assert(loadWorktrees(pkgB, "legacy").some((r) => r.taskId === "t-root-legacy"), "子目录 loadWorktrees 应兼容发现仓根遗留 worktree");
		assert(worktreeArtifacts(pkgB, "legacy").length > 0, "子目录 worktreeArtifacts 应兼容拦截仓根遗留 worktree");
		let blockedLegacy = false;
		try {
			deleteTeamState(pkgB, "legacy");
		} catch (err) {
			blockedLegacy = String(err.message).includes("worktree");
		}
		assert(blockedLegacy, "子目录 deleteTeamState 绝不能绕过仓根遗留 worktree 保护");

		// 清理后两处均可顺利清空
		assert(removeWorktree(recA, { force: true }).ok, "清理 recA");
		assert(removeWorktree(recRootLegacy, { force: true, teamName: "legacy" }).ok, "清理 recRootLegacy");
		assert(worktreeArtifacts(pkgA).length === 0 && worktreeArtifacts(pkgB, "legacy").length === 0, "清理后应无残留 worktree");
		deleteTeamState(pkgB, "legacy");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

await check("StatusTracker.onActiveMs 接线：成员累计活跃时长单调持久化至 team.json 并跨重启保留", async () => {
	const { load, hireMembers, saveTeam, loadTeam, ensureDirs, runtimeModule } = await import("./lib/context.mjs");
	const { stewardPaths } = await load("project/paths.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-active-ms-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "小满", role: "worker", department: "" }], hireMembers);
		saveTeam(paths, team);

		const rt = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		try {
			rt.tracker.begin("w1", "t-active-1");
			await new Promise((resolve) => setTimeout(resolve, 25));
			rt.tracker.finish("w1");
			const afterFirst = loadTeam(paths).members.w1?.totalActiveMs ?? 0;
			assert(afterFirst > 0, `第一轮结束后 team.json 应持久化 totalActiveMs > 0，实际 ${afterFirst}`);

			rt.tracker.begin("w1", "t-active-2");
			await new Promise((resolve) => setTimeout(resolve, 25));
			rt.tracker.finish("w1");
			const afterSecond = loadTeam(paths).members.w1?.totalActiveMs ?? 0;
			assert(afterSecond > afterFirst, `第二轮结束后 totalActiveMs 应单调递增（${afterFirst} → ${afterSecond}）`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("Pause 持久化 + 释放 waitBarriers、PlanEntry 按 teamName 隔离、退出/切队保留 Boss 缓冲", async () => {
	const { load, hireMembers, saveTeam, loadTeam, ensureDirs, runtimeModule } = await import("./lib/context.mjs");
	const { stewardPaths } = await load("project/paths.js");
	const { writePlanEntry, readPlanEntry } = await load("extension/plan-entry.js");

	// 1) PlanEntry 按 teamName 隔离（旧版无 teamName 仅归 default）
	const branch = [];
	const fakePi = {
		appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
	};
	const fakeCtx = { sessionManager: { getBranch: () => branch } };
	writePlanEntry(fakePi, { task: "默认团队目标" }); // legacy 无 teamName
	writePlanEntry(fakePi, { teamName: "alpha", taskId: "t-alpha", task: "Alpha 专属目标" });
	assert(readPlanEntry(fakeCtx, "alpha")?.task === "Alpha 专属目标", "alpha 应读到自身 PlanEntry");
	assert(readPlanEntry(fakeCtx, "default")?.task === "默认团队目标", "default 应兼容读到无 teamName 的旧条目");
	assert(readPlanEntry(fakeCtx, "beta") === undefined, "空团队 beta 不得串扰读到 default/alpha 的 PlanEntry");

	// 2) Pause 持久化 + waitBarriers 释放 + 重启恢复 talk-only 成员 + Boss 缓冲落盘重放
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-persist-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "小满", role: "worker", department: "" }], hireMembers);
		saveTeam(paths, team);

		const rt1 = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt1.pool.abort = async () => {};
		rt1.pool.setContext = async () => {};
		try {
			// 模拟 talk-only 运行成员（无任务账本行）+ Boss 运行中有一条未投出缓冲回执
			rt1.tracker.begin("w1");
			rt1.setBossState("running");
			rt1.announceToBoss("关闸前待投回执-1", false);
			const paused = await rt1.pauseWork("用户临时暂停");
			assert(paused.ok && rt1.isPaused, `暂停应成功：${paused.message}`);
			assert(existsSync(join(paths.root, "pause-state.json")), "暂停态应原子落盘至 pause-state.json");
			assert(rt1.persistBossBuffer() === 1, "退出前 persistBossBuffer 应保存 1 条未投出 Boss 回执");
			assert(existsSync(join(paths.root, "boss-buffer.json")), "boss-buffer.json 应已落盘");
		} finally {
			rt1.stop();
		}

		// 模拟重启 / reload 后新建 StewardRuntime：自动恢复暂停态、talk-only 成员及 Boss 缓冲
		const replayed = [];
		const rt2 = new runtimeModule.StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, mode) => { replayed.push({ text, mode }); },
			onChange: () => {},
		});
		const woken = [];
		rt2.pool.setContext = async () => {};
		rt2.pool.insert = async (who, text) => { woken.push({ who, text }); return ""; };
		try {
			assert(rt2.isPaused, "重启后应保持暂停态，绝不蒸发");
			assert(rt2.flushReplayedBoss() === true && replayed.some((r) => r.text.includes("关闸前待投回执-1")), `重启后应重放持久化 Boss 缓冲：${JSON.stringify(replayed)}`);
			assert(!existsSync(join(paths.root, "boss-buffer.json")), "重放加载后应清理 boss-buffer.json");

			rt2.tracker.markPaused("w1");
			const resumed = await rt2.resumeWork();
			assert(resumed.ok && !rt2.isPaused, `恢复工作应成功：${resumed.message}`);
			assert(woken.some((w) => w.who === "w1"), `恢复工作应唤醒重启前暂停的 talk-only 成员 w1：${JSON.stringify(woken)}`);
			assert(!existsSync(join(paths.root, "pause-state.json")), "恢复后应清理 pause-state.json");
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("paths：active-team 指针 rename 失败只清理本次 tmp，旧指针与原始错误都保留", async () => {
	const { load } = await import("./lib/context.mjs");
	const { writeActiveTeam, activeTeamFile } = await load("project/paths.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-active-team-tmp-"));
	try {
		writeActiveTeam(dir, "alpha");
		const file = activeTeamFile(dir);
		// 目标换成目录：rename 文件→目录必失败，故障可重复。
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			writeActiveTeam(dir, "beta");
		} catch (error) {
			failed = error;
		}
		assert(failed, "目标被目录占住时写指针必须失败（旧码 rename 抛错但留下 tmp）");
		assert(statSync(file).isDirectory(), "写失败不得动旧目标");
		assert(
			!readdirSync(join(dir, ".pi/steward")).some((name) => name.includes(".tmp")),
			`rename 失败不得残留 tmp：${JSON.stringify(readdirSync(join(dir, ".pi/steward")))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// POSIX 默认 ACL 会让 O_EXCL 实际 mode 变成 0640（other::---）；不能用 umask 重算成 0644，
// 否则写阶段和发布后都会把 other 读权放大。setfacl 缺失时直接用 libacl 设置默认 ACL。
await check("atomic-file：POSIX 默认 ACL 的缺失目标以 inode 实际 mode 为准，不放大 other 读权", async () => {
	if (process.platform !== "linux") skip("POSIX ACL 仅在 Linux 覆盖");
	const { load } = await import("./lib/context.mjs");
	const { replaceFileAtomic } = await load("project/atomic-file.js");
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-acl-"));
	try {
		const aclScript = [
			"import ctypes, sys",
			'lib = ctypes.CDLL("libacl.so.1")',
			"lib.acl_from_text.restype = ctypes.c_void_p",
			"lib.acl_from_text.argtypes = [ctypes.c_char_p]",
			"lib.acl_set_file.restype = ctypes.c_int",
			"lib.acl_set_file.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]",
			"lib.acl_free.argtypes = [ctypes.c_void_p]",
			'acl = lib.acl_from_text(b"u::rwx,g::r-x,o::---")',
			"if lib.acl_set_file(sys.argv[1].encode(), 0x4000, acl) != 0:",
			"    raise SystemExit(1)",
			"lib.acl_free(acl)",
		].join("\n");
		try {
			execFileSync("python3", ["-c", aclScript, dir], { stdio: "ignore" });
		} catch {
			skip("找不到 python3/libacl，无法构造 POSIX 默认 ACL");
		}
		// 旧 O_EXCL 在同一默认 ACL 下的实际权限就是 0640，而不是 umask 022 的 0644。
		const probe = join(dir, "acl-probe");
		closeSync(openSync(probe, "wx"));
		assert((statSync(probe).mode & 0o777) === 0o640, `O_EXCL 实际权限应为 ACL 0640：${(statSync(probe).mode & 0o777).toString(8)}`);
		rmSync(probe, { force: true });

		const target = join(dir, "acl-target.json");
		const tmp = join(dir, "acl-target.json.tmp");
		const seen = [];
		replaceFileAtomic(tmp, target, (tmpPath) => {
			seen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "ACL 正文", "utf8");
		});
		assert(seen[0] !== undefined, "回调应拿到 owned tmp");
		assert((seen[0] & 0o007) === 0, `写阶段临时文件不得扩大 other 读权：${seen[0]?.toString(8)}`);
		assert((statSync(target).mode & 0o777) === 0o640, `发布后应保持 ACL 实际 0640，实际 ${(statSync(target).mode & 0o777).toString(8)}`);
		assert((statSync(target).mode & 0o007) === 0, "发布后不得扩大 other 读权");
		assert(readFileSync(target, "utf8") === "ACL 正文", "ACL 目标内容应完整写入");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("atomic-file：默认 ACL 去 owner 写位的缺失目标仍能独占发布 0440", async () => {
	if (process.platform !== "linux") skip("POSIX ACL 仅在 Linux 覆盖");
	const { load } = await import("./lib/context.mjs");
	const { writeFileAtomicIfAbsent } = await load("project/atomic-file.js");
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-absent-acl-"));
	try {
		const aclScript = [
			"import ctypes, sys",
			'lib = ctypes.CDLL("libacl.so.1")',
			"lib.acl_from_text.restype = ctypes.c_void_p",
			"lib.acl_from_text.argtypes = [ctypes.c_char_p]",
			"lib.acl_set_file.restype = ctypes.c_int",
			"lib.acl_set_file.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]",
			"lib.acl_free.argtypes = [ctypes.c_void_p]",
			'acl = lib.acl_from_text(b"u::r-x,g::r-x,o::---")',
			"if lib.acl_set_file(sys.argv[1].encode(), 0x4000, acl) != 0:",
			"    raise SystemExit(1)",
			"lib.acl_free(acl)",
		].join("\n");
		try {
			execFileSync("python3", ["-c", aclScript, dir], { stdio: "ignore" });
		} catch {
			skip("找不到 python3/libacl，无法构造 POSIX 默认 ACL");
		}
		const target = join(dir, "absent.json");
		let seenFd = false;
		const ok = writeFileAtomicIfAbsent(target, (_tmp, fd) => {
			seenFd = typeof fd === "number";
			writeFileSync(fd, "ACL 0440 正文", "utf8");
		});
		assert(ok, "缺失目标应独占发布成功");
		assert(seenFd, "写入应使用 O_EXCL 打开的 fd，不能按路径重开");
		assert((statSync(target).mode & 0o777) === 0o440, `ACL 缺失目标应保持 0440，实际 ${(statSync(target).mode & 0o777).toString(8)}`);
		assert(readFileSync(target, "utf8") === "ACL 0440 正文", "ACL 缺失目标内容应完整");
		assert(readdirSync(dir).every((name) => name === "absent.json"), `不得残留本次 tmp：${JSON.stringify(readdirSync(dir))}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
await check("atomic-file：预存同名 tmp 哨兵不被动，写盘改走本次独占创建的临时名", async () => {
	const { load } = await import("./lib/context.mjs");
	const { replaceFileAtomic } = await load("project/atomic-file.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-owned-"));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		// 上一条崩溃留下的同名 tmp（或并发写抢先占用）：不是本次创建的，绝不能被接管或删除。
		writeFileSync(tmp, "预存哨兵");
		replaceFileAtomic(tmp, target, (ownedTmp) => writeFileSync(ownedTmp, "新内容"));
		assert(readFileSync(target, "utf8") === "新内容", "写盘结果应落到目标文件");
		assert(readFileSync(tmp, "utf8") === "预存哨兵", "预存哨兵不是本次创建，必须原样保留");
		assert(
			readdirSync(dir).every((name) => name === "ledger.json" || name === "ledger.json.tmp"),
			`写入后不得留下本次临时文件：${JSON.stringify(readdirSync(dir))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("atomic-file：临时文件写好之后回调抛错也要清掉本次 tmp，原始错误原样抛出", async () => {
	const { load } = await import("./lib/context.mjs");
	const { replaceFileAtomic } = await load("project/atomic-file.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-throw-"));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		writeFileSync(target, "旧内容");
		const boom = new Error("补读失败");
		let failed;
		try {
			replaceFileAtomic(tmp, target, (ownedTmp) => {
				writeFileSync(ownedTmp, "半成品");
				throw boom;
			});
		} catch (error) {
			failed = error;
		}
		assert(failed === boom, "必须原样抛回回调错误，不能伪装成清理失败");
		assert(readFileSync(target, "utf8") === "旧内容", "写失败不得动旧目标");
		assert(
			!readdirSync(dir).some((name) => name !== "ledger.json"),
			`tmp 已写出后抛错也必须清掉本次临时文件：${JSON.stringify(readdirSync(dir))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("atomic-file：目标 mode 私有时写入途中也不宽于目标，无目标时沿用旧 umask 语义", async () => {
	const { load } = await import("./lib/context.mjs");
	const { replaceFileAtomic } = await load("project/atomic-file.js");
	const { writeActiveTeam, activeTeamFile } = await load("project/paths.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-mode-"));
	const umaskMode = 0o666 & ~process.umask();
	try {
		// 保权限入口（team.ts writeTextAtomic 走同一条 helper）：目标 0o600，临时文件从创建起就是 0o600。
		const secret = join(dir, "secret.json");
		writeFileSync(secret, "旧内容", { mode: 0o600 });
		chmodSync(secret, 0o600);
		const seen = [];
		replaceFileAtomic(`${secret}.${process.pid}.tmp`, secret, (tmpPath) => {
			seen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "敏感正文", "utf8");
			seen.push(statSync(tmpPath).mode & 0o777);
		});
		assert(seen.join(",") === "384,384", `写入前/后临时文件都不得宽于 0o600，实际 ${seen.map((m) => m.toString(8)).join(",")}`);
		assert((statSync(secret).mode & 0o777) === 0o600, `私有目标最终 mode 必须仍是 0o600，实际 ${(statSync(secret).mode & 0o777).toString(8)}`);
		assert(readFileSync(secret, "utf8") === "敏感正文", "内容应完整写入");

		// 历史兼容：已有 0400 目标在普通写入口仍应成功并原样保权限；临时文件只多出 owner 写位，
		// 不能把 group/other 的读写位放大。
		const readonly = join(dir, "readonly.json");
		writeFileSync(readonly, "旧只读", { mode: 0o400 });
		chmodSync(readonly, 0o400);
		const readonlySeen = [];
		replaceFileAtomic(`${readonly}.${process.pid}.tmp`, readonly, (tmpPath) => {
			readonlySeen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "新只读", "utf8");
		});
		assert((readonlySeen[0] & 0o077) === 0, `写入途中临时文件不得放大 group/other 权限：${readonlySeen[0].toString(8)}`);
		assert((statSync(readonly).mode & 0o777) === 0o400, `0400 目标最终 mode 必须原样保留，实际 ${(statSync(readonly).mode & 0o777).toString(8)}`);
		assert(readFileSync(readonly, "utf8") === "新只读", "0400 目标内容应完整写入");

		// 生产普通写入口 writeTextAtomic 也必须能覆盖 0400 文件并保权限，而不是只有裸 helper 能过。
		const { writeTextAtomic } = await load("team/team.js");
		const writeEntry = join(dir, "write-entry.md");
		writeFileSync(writeEntry, "旧入口正文", { mode: 0o400 });
		chmodSync(writeEntry, 0o400);
		writeTextAtomic(writeEntry, "新入口正文");
		assert((statSync(writeEntry).mode & 0o777) === 0o400, `writeTextAtomic 0400 目标 mode 必须原样保留，实际 ${(statSync(writeEntry).mode & 0o777).toString(8)}`);
		assert(readFileSync(writeEntry, "utf8") === "新入口正文", "writeTextAtomic 0400 目标内容应完整写入");

		// 新目标在「合法但去掉 owner 写位」的 umask 下也必须先写成功，再发布预期权限。
		const noOwnerWrite = join(dir, "no-owner-write.json");
		const savedUmask = process.umask(0o222);
		try {
			replaceFileAtomic(`${noOwnerWrite}.${process.pid}.tmp`, noOwnerWrite, (tmpPath) => {
				writeFileSync(tmpPath, "无 owner 写位也能写", "utf8");
			});
		} finally {
			process.umask(savedUmask);
		}
		assert((statSync(noOwnerWrite).mode & 0o777) === 0o444, `无 owner 写位 umask 应发布 0444，实际 ${(statSync(noOwnerWrite).mode & 0o777).toString(8)}`);
		assert(readFileSync(noOwnerWrite, "utf8") === "无 owner 写位也能写", "内容应完整写入");

		// 普通入口：目标不存在时沿用旧 umask 语义（不强行写死 0o600/0o644）。
		const plain = join(dir, "plain.json");
		replaceFileAtomic(`${plain}.${process.pid}.tmp`, plain, (tmpPath) => {
			writeFileSync(tmpPath, "普通正文", "utf8");
			seen.push(statSync(tmpPath).mode & 0o777);
		});
		assert(seen[2] === umaskMode, `无目标时临时文件应跟随 umask（期望 ${umaskMode.toString(8)}，实际 ${seen[2].toString(8)}）`);
		assert((statSync(plain).mode & 0o777) === umaskMode, `无目标时最终 mode 应跟随 umask，实际 ${(statSync(plain).mode & 0o777).toString(8)}`);

		// 指针入口（plain）：旧目标 mode 被沿用，至少不会因原子写被放宽。
		writeActiveTeam(dir, "alpha");
		chmodSync(activeTeamFile(dir), 0o600);
		writeActiveTeam(dir, "beta");
		assert((statSync(activeTeamFile(dir)).mode & 0o777) === 0o600, "active-team 指针写回后不得被放宽权限");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("ensureDirs：并发前台先写好黑板时，初始化空看板不得清空已写内容", async () => {
	const { load } = await import("./lib/context.mjs");
	const { ensureDirs, writeBoard } = await load("team/team.js");
	const { stewardPaths, boardFile } = await load("project/paths.js");
	const fsDefault = (await import("node:fs")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const dir = mkdtempSync(join(tmpdir(), "steward-board-race-"));
	const fresh = mkdtempSync(join(tmpdir(), "steward-board-fresh-"));
	try {
		const paths = stewardPaths(dir);
		const board = boardFile(paths);
		// 明确闸门：第二个前台先走生产写看板路径完整写入，再把第一个前台的「三态判定」钉成「缺失」，
		// 复现「先判缺失、`wx` 随后撞 EEXIST」的竞态窗口。钉的是初始化真正依赖的 lstat 判据，
		// 而不是 existsSync——后者已不再是创建路径上的检查。
		writeBoard(paths, "# 另一前台写好的黑板\n");
		const originalLstatSync = fsDefault.lstatSync;
		let gated = 0;
		fsDefault.lstatSync = (target, ...rest) => {
			if (String(target) === board && gated === 0) {
				gated += 1;
				return undefined;
			}
			return originalLstatSync(target, ...rest);
		};
		syncBuiltinESMExports();
		let warnings;
		try {
			warnings = ensureDirs(paths);
		} finally {
			fsDefault.lstatSync = originalLstatSync;
			syncBuiltinESMExports();
		}
		assert(
			readFileSync(board, "utf8") === "# 另一前台写好的黑板\n",
			`并发写入的黑板内容必须原样保留：${JSON.stringify(readFileSync(board, "utf8"))}`,
		);
		// 后到者撞 EEXIST 属正常重复启动：不得产生告警，也不留临时文件。
		assert(warnings.length === 0, `看板已被别人建好时不得产生告警：${JSON.stringify(warnings)}`);
		assert(
			!readdirSync(paths.root).some((name) => name.includes(".tmp")),
			`独占创建失败让路时不得残留临时文件：${JSON.stringify(readdirSync(paths.root))}`,
		);

		// 已有看板 + 目录可读不可写：正常重复启动只走免写快路径，不得因「试图原子重写」冒出虚假告警。
		chmodSync(paths.root, 0o500);
		try {
			assert(ensureDirs(paths).length === 0, "看板已存在且目录不可写时不得产生告警");
		} finally {
			chmodSync(paths.root, 0o700);
		}
		assert(readFileSync(board, "utf8") === "# 另一前台写好的黑板\n", "免写快路径不得改动已有看板");
		assert(gated === 1, `空看板创建前应恰好命中一次三态判定，实际 ${gated}；看板路径 ${board}`);

		// 原始初始化语义保留：全新状态目录仍建出空看板。
		assert(ensureDirs(stewardPaths(fresh)).length === 0, "全新目录初始化不应有告警");
		assert(existsSync(boardFile(stewardPaths(fresh))), "全新目录初始化必须建出黑板");
		assert(readFileSync(boardFile(stewardPaths(fresh)), "utf8") === "", "全新看板内容应为空串");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(fresh, { recursive: true, force: true });
	}
});

await check("ensureDirs：看板路径被目录占用时报明确路径与原因，不删除也不覆写", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-board-dir-"));
	try {
		const paths = stewardPaths(dir);
		const board = paths.board;
		mkdirSync(board, { recursive: true });
		// 目录占位时 `existsSync` 判「已存在」，旧实现直接跳过创建，启动零告警、后续读写 EISDIR。
		assert(existsSync(board), "目录占位时 existsSync 仍应为 true（旧实现因此静默跳过）");
		const warnings = ensureDirs(paths);
		assert(warnings.length === 1, `目录占位必须且只报一条降级：${JSON.stringify(warnings)}`);
		assert(warnings[0].includes("共享黑板不可用") && warnings[0].includes(board), `告警须带「共享黑板不可用」与真实路径：${warnings[0]}`);
		assert(warnings[0].includes("目录"), `告警须说明是被目录占用：${warnings[0]}`);
		assert(lstatSync(board).isDirectory(), "初始化不得删除或覆写占用路径的目录");
		assert(readdirSync(board).length === 0, "占用目录内容不得被改动");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("ensureDirs：看板路径是悬挂链接（POSIX）时报明确原因且不删不改链接", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-board-dangling-"));
	try {
		const paths = stewardPaths(dir);
		const board = paths.board;
		mkdirSync(paths.root, { recursive: true });
		const missingTarget = join(dir, "no-such-board-target.md");
		symlinkSync(missingTarget, board);
		// POSIX 语义：悬挂链接本身存在（lstat 可见），但跟随链接的 existsSync/stat 报不存在——
		// 旧实现在这里认为「没看板」，`wx` 撞 EEXIST 后被当作正常重复启动静默吞掉。
		assert(lstatSync(board).isSymbolicLink(), "悬挂链接本身必须存在");
		assert(!existsSync(board), "悬挂链接的 existsSync 应为 false（跟随目标失败）");
		const warnings = ensureDirs(paths);
		assert(warnings.length === 1, `悬挂链接必须且只报一条降级：${JSON.stringify(warnings)}`);
		assert(warnings[0].includes("共享黑板不可用") && warnings[0].includes(board), `告警须带路径：${warnings[0]}`);
		assert(warnings[0].includes("悬挂") && warnings[0].includes("不存在"), `告警须说明是悬挂链接：${warnings[0]}`);
		assert(lstatSync(board).isSymbolicLink(), "悬挂链接不得被删除或改写");
		assert(readlinkSync(board) === missingTarget, `链接指向不得被改动：${readlinkSync(board)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("ensureDirs：看板是指向普通文件的有效旧链接时保持兼容（免写零告警）", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-board-link-"));
	try {
		const paths = stewardPaths(dir);
		const board = paths.board;
		mkdirSync(paths.root, { recursive: true });
		const real = join(dir, "real-board.md");
		writeFileSync(real, "# 旧黑板\n", "utf8");
		symlinkSync(real, board);
		assert(ensureDirs(paths).length === 0, "指向普通文件的有效链接属正常已有看板，不得告警");
		assert(lstatSync(board).isSymbolicLink(), "有效链接不得被替换成普通文件");
		assert(readFileSync(real, "utf8") === "# 旧黑板\n", "有效链接目标内容不得被改动");
		assert(readBoard(paths) === "# 旧黑板\n", "有效链接的看板正文必须可读回");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("ensureDirs：三态判定之后坏占位才抢进来时，EEXIST 复判仍报明确原因", async () => {
	const { load } = await import("./lib/context.mjs");
	const { ensureDirs } = await load("team/team.js");
	const { stewardPaths, boardFile } = await load("project/paths.js");
	const fsDefault = (await import("node:fs")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const dir = mkdtempSync(join(tmpdir(), "steward-board-race-bad-"));
	try {
		const paths = stewardPaths(dir);
		const board = boardFile(paths);
		// 竞态：第一次判型看到「缺失」，随后目录占位在 `wx` 之前抢进同一路径（命中 EEXIST）。
		const originalLstatSync = fsDefault.lstatSync;
		let gated = 0;
		fsDefault.lstatSync = (target, ...rest) => {
			if (String(target) === board && gated === 0) {
				gated += 1;
				rmSync(board, { force: true });
				mkdirSync(board, { recursive: true });
				return undefined;
			}
			return originalLstatSync(target, ...rest);
		};
		syncBuiltinESMExports();
		let warnings;
		try {
			warnings = ensureDirs(paths);
		} finally {
			fsDefault.lstatSync = originalLstatSync;
			syncBuiltinESMExports();
		}
		assert(gated === 1, `竞态闸门应恰好命中一次判型，实际 ${gated}`);
		assert(warnings.length === 1, `EEXIST 复判发现的坏占位必须报一条降级：${JSON.stringify(warnings)}`);
		assert(warnings[0].includes("共享黑板不可用") && warnings[0].includes(board) && warnings[0].includes("目录"), `告警须带路径与占用原因：${warnings[0]}`);
		assert(lstatSync(board).isDirectory(), "复判只报不修：抢进来的目录不得被删除或覆写");
	} finally {
		fsDefault.lstatSync = (await import("node:fs")).default.lstatSync;
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("readBoard／readDepartmentBoard：FIFO 占位在真实读入口不阻塞，初始化只告警不改占位", () => {
	if (process.platform === "win32") {
		skip("mkfifo 仅在 POSIX 可用");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-board-fifo-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		rmSync(paths.board, { force: true });
		execFileSync("mkfifo", [paths.board]);
		assert(lstatSync(paths.board).isFIFO(), "fixture 应为 FIFO 占位");
		mkdirSync(paths.boards, { recursive: true });
		const deptBoard = join(paths.boards, "docs.md");
		execFileSync("mkfifo", [deptBoard]);
		// 真子进程 + kill timeout：旧实现 readFileSync(FIFO) 会同步阻塞到有写端出现，把整个回合挂死。
		const probe = join(dir, "read-probe.mjs");
		writeFileSync(
			probe,
			`import { readBoard, readDepartmentBoard } from ${JSON.stringify(join(buildDir, "team/team.js"))};\n` +
				`import { stewardPaths } from ${JSON.stringify(join(buildDir, "project/paths.js"))};\n` +
				`const paths = stewardPaths(${JSON.stringify(dir)});\n` +
				`process.stdout.write(JSON.stringify({ board: readBoard(paths), dept: readDepartmentBoard(paths, "docs") }));\n`,
			"utf8",
		);
		const child = spawnSync(process.execPath, [probe], { timeout: 5000, killSignal: "SIGKILL", encoding: "utf8" });
		assert(
			child.error === undefined && child.status === 0,
			`FIFO 上读看板不得阻塞被 kill：${child.error?.message ?? `status ${child.status}`} / ${child.stderr}`,
		);
		const out = JSON.parse(child.stdout);
		assert(out.board === "", `根看板被 FIFO 占用时应返回空串，实际 ${JSON.stringify(out.board)}`);
		assert(out.dept === "", `部门看板被 FIFO 占用时应返回空串，实际 ${JSON.stringify(out.dept)}`);
		// 初始化：只报带路径与原因（特殊文件）的降级，FIFO 占位原样保留。
		const warnings = ensureDirs(paths);
		assert(warnings.length === 1, `FIFO 占位必须且只报一条降级：${JSON.stringify(warnings)}`);
		assert(warnings[0].includes("共享黑板不可用") && warnings[0].includes(paths.board) && warnings[0].includes("特殊文件"), `告警须带路径与原因：${warnings[0]}`);
		assert(lstatSync(paths.board).isFIFO(), "初始化不得删除或改写 FIFO 占位");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
