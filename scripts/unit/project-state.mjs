import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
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
	loadTeam,
	readBoard,
	saveTeam,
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
	const { createWaitTool } = await load("tools/wait.js");
	const { createProposePlanTool } = await load("tools/boss/propose-plan.js");
	const { createHireTool } = await load("tools/boss/hire.js");
	const { createFinishTool } = await load("tools/boss/finish.js");
	for (const role of ["manager", "worker", "reviewer", "planner"]) {
		assert(toolsForRole(role).includes("codemode"), `${role} 默认工具表应包含 codemode`);
	}
	assert(createWaitTool("boss", () => {}).exposure === "model-only", "wait 应标为 model-only");
	assert(createProposePlanTool(() => {}, () => {}).exposure === "model-only", "propose_plan 应标为 model-only");
	assert(createHireTool(() => {}).exposure === "model-only", "hire 应标为 model-only");
	assert(createFinishTool(() => {}).exposure === "model-only", "finish 应标为 model-only");
	assert(pickConfig({}, "config.json").codemode === true, "默认应启用 codemode");
	assert(pickConfig({ codemode: false }, "config.json").codemode === false, "config 应支持关闭 codemode");
	const preview = statusModule.describeTool("codemode", {
		code: "// @options: {\"timeout_ms\": 5000}\n\nconst out = await tools.ls({});\nreturn out;",
	});
	assert(preview === "codemode const out = await tools.ls({});", `面板应提取首行有效 JS：${preview}`);
});

// ---- 黑板 ----
await check("黑板：ensureDirs 建出空的 board.md，写入可读回", () => {
	const { paths } = freshProject("board");
	assert(readBoard(paths) === "", "初始应为空");
	writeBoard(paths, "# 目标\n- 修 README\n");
	assert(readBoard(paths).includes("修 README"), "写回失败");
});

// ---- 状态目录兼容 ----
await check("路径：新目录空壳不遮住旧花名册，已有新花名册优先", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-legacy-roster-"));
	try {
		const legacy = join(dir, ".steward");
		mkdirSync(legacy);
		const oldPaths = stewardPaths(dir);
		const oldTeam = loadTeam(oldPaths);
		hireMembers(oldTeam, oldPaths, [{ name: "w1", role: "worker" }]);
		saveTeam(oldPaths, oldTeam);
		const preferred = join(dir, ".pi/steward");
		mkdirSync(preferred, { recursive: true });
		const resumed = stewardPaths(dir);
		assert(resumed.root === legacy && loadTeam(resumed).members.w1, "只有空壳时仍应读到旧花名册");
		writeFileSync(join(preferred, "team.json"), JSON.stringify({ ...oldTeam, members: {} }));
		assert(stewardPaths(dir).root === preferred, "已有新花名册时使用新位置，即使团队为空");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- 清除全部设定 ----
await check("clear：新旧目录都删掉，别留下老 .steward/ 被回退逻辑读回来", () => {
	const { dir, paths } = freshProject("wipe");
	// 造点内容，确认不是只删空目录。
	writeFileSync(join(paths.root, "team.json"), JSON.stringify({ members: { w1: {} } }));
	mkdirSync(join(dir, ".steward"), { recursive: true });
	writeFileSync(join(dir, ".steward", "team.json"), "{}");
	const { removed } = wipeStewardState(dir);
	assert(removed.length === 2, `应删两个位置，实际 ${removed.join(",")}`);
	assert(!existsSync(paths.root), ".pi/steward 还在");
	assert(!existsSync(join(dir, ".steward")), ".steward 还在");
	// 幂等：再删一次不报错、返回空。
	assert(wipeStewardState(dir).removed.length === 0, "第二次应该没东西可删");
	// 不许伤到代码/别的插件状态。
	assert(existsSync(join(dir, ".pi")), ".pi 目录被误删");
});

await check("只读沙箱：reviewer / manager 默认启用 bwrap 改写 bash，禁用或无沙箱时安全降级且不破坏配置", async () => {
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
