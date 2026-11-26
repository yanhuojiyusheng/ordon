/**
 * 不依赖测试框架的单元自检。
 *
 * 做法：先用 tsc 把 src/ 编到临时目录，再对着编出来的 JS 跑断言。
 * 这样断言跑的是真正会被 pi 加载的那份代码，不需要 tsx / vitest。
 *
 *   pnpm unit            # 编 + 跑
 *   node scripts/unit.mjs --skip-build
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = new URL("..", import.meta.url).pathname;
const skipBuild = process.argv.includes("--skip-build");
const buildDir = join(tmpdir(), "steward-unit");

if (!skipBuild) {
	rmSync(buildDir, { recursive: true, force: true });
	execFileSync(
		join(root, "node_modules/.bin/tsc"),
		["--noEmit", "false", "--outDir", buildDir, "--declaration", "false", "--sourceMap", "false"],
		{ cwd: root, stdio: "inherit" },
	);
}

const load = (file) => import(pathToFileURL(join(buildDir, file)).href);
const { hireMembers, fireMembers, loadTeam, saveTeam, ensureDirs, assertCodename, findCodename, writeBoard, readBoard } =
	await load("team.js");
const { stewardPaths } = await load("paths.js");
const { evaluateHire } = await load("hire.js");
const { toolsForRole, ROLE_TOOLS } = await load("rack-protocol.js");
const { DEFAULT_CONFIG } = await load("types.js");
const { withBoard, StewardRuntime } = await load("runtime.js");
const { buildStewardState, escapePromptPayload } = await load("inject.js");
const { LiveContext } = await load("retention.js");
const { bar } = await load("frame.js");
const { cleanGhost, panelRow } = await load("ui.ts".replace("ts", "js"));
const { visibleWidth } = await import("@earendil-works/pi-tui");

let failed = 0;
const check = (name, fn) => {
	try {
		fn();
		console.log(`PASS  ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL  ${name}: ${error.message}`);
	}
};

const assert = (cond, message) => {
	if (!cond) throw new Error(message);
};

/** 每次拿一个干净的项目目录。 */
const freshProject = (tag) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
};

// ---- codename 校验 ----
check("codename：岗位名被拒", () => {
	for (const bad of ["docs", "worker", "fixer", "Dev", "docs-bot", "tester2", "文档", "主管"]) {
		let threw = false;
		try {
			assertCodename(bad, "x");
		} catch (error) {
			threw = /岗位名/.test(error.message);
		}
		assert(threw, `${bad} 应该被拒`);
	}
});

check("codename：人名放行 + 空值回落", () => {
	assert(assertCodename("阿岩", "w1") === "阿岩", "中文名应放行");
	assert(assertCodename("老陈", "w1") === "老陈", "中文名应放行");
	assert(assertCodename("Ada", "w1") === "Ada", "英文名应放行");
	assert(assertCodename("", "w1") === "w1", "空值要回落到 name");
	assert(assertCodename(undefined, "w2") === "w2", "undefined 要回落到 name");
});

// ---- 批量雇佣 ----
check("批量雇佣：3 人一次落盘，codename 独立于 name", () => {
	const { paths, team } = freshProject("hire");
	const hired = hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "修复" },
		{ name: "rev", codename: "小满", role: "reviewer", department: "修复" },
		{ name: "plan", codename: "老陈", role: "planner", department: "修复" },
	]);
	saveTeam(paths, team);
	const back = loadTeam(paths);
	assert(hired.length === 3, `应招到 3 人，实际 ${hired.length}`);
	assert(Object.keys(back.members).length === 3, "team.json 应有 3 人");
	assert(back.members.w1.codename === "阿岩", "codename 没落盘");
	assert(back.members.rev.role === "reviewer", "role 没落盘");
	assert(findCodename(back, "小满") === "rev", "codename 反查失败");
	assert(back.departments.length === 1, "同一个部门名不该建两个部门");
});

check("批量雇佣：重名 codename 整批不落盘", () => {
	const { paths, team } = freshProject("dupc");
	let threw = "";
	try {
		hireMembers(team, paths, [
			{ name: "a1", codename: "阿岩", role: "worker", department: "d" },
			{ name: "a2", codename: "阿岩", role: "worker", department: "d" },
		]);
	} catch (error) {
		threw = error.message;
	}
	assert(/已被 a1 占用/.test(threw), `应报 codename 冲突，实际: ${threw || "(无异常)"}`);
	assert(Object.keys(team.members).length === 0, "整批失败时不该有人落盘");
});

check("批量解雇：3 人一次开掉", () => {
	const { paths, team } = freshProject("fire");
	hireMembers(team, paths, [
		{ name: "a", codename: "甲", role: "worker", department: "d" },
		{ name: "b", codename: "乙", role: "worker", department: "d" },
		{ name: "c", codename: "丙", role: "worker", department: "d" },
	]);
	fireMembers(team, paths, ["a", "b", "c"]);
	assert(Object.keys(team.members).length === 0, "应全部开除");
	assert(team.departments.length === 0, "空部门应被清掉");
});

check("批量解雇：名单里有不存在的名字就整批不动", () => {
	const { paths, team } = freshProject("fire2");
	hireMembers(team, paths, [
		{ name: "a", codename: "甲", role: "worker", department: "d" },
		{ name: "b", codename: "乙", role: "worker", department: "d" },
	]);
	let threw = false;
	try {
		fireMembers(team, paths, ["a", "ghost"]);
	} catch {
		threw = true;
	}
	assert(threw, "应抛错");
	assert(Object.keys(team.members).length === 2, "失败时不该开除任何人");
});

// ---- 批次阈值 ----
check("批次审批：3→6 只算一次 +100%", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	for (const name of ["a", "b", "c"]) {
		team.members[name] = { name, codename: name, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
	}
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 3);
	assert(verdict.allowed, "不该硬拒");
	assert(verdict.needsApproval, "3→6 应需审批");
	assert(/batch 3/.test(verdict.reason) || /\+100%/.test(verdict.reason), `理由应体现批次量: ${verdict.reason}`);
});

check("批次审批：空团队招 3 人也必须审批（初始团队要用户点头）", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 3);
	assert(verdict.allowed, `空团队首批应允许（只是要审批）: ${verdict.reason}`);
	assert(verdict.needsApproval, `初始团队必须弹框让用户同意: ${verdict.reason}`);
	assert(!verdict.smallQuota, "初始团队不属于小额度，超时不能自批");
});

check("批次审批：整批超硬上限就整批拒", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	for (let i = 0; i < DEFAULT_CONFIG.maxTeamSize - 1; i++) {
		team.members[`m${i}`] = { name: `m${i}`, codename: `m${i}`, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
	}
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 5);
	assert(!verdict.allowed, "超上限应硬拒");
});

// ---- 黑板拼进派活文本 ----
check("黑板：内容非空时包在 <steward-board> 里拼到任务前面", () => {
	assert(withBoard("", "干活") === "干活", "空黑板不该拼");
	assert(withBoard("   ", "干活") === "干活", "全空白也不该拼");
	const out = withBoard("# 目标\n修 README\n", "改错字");
	assert(out.startsWith("<steward-board>"), "应有 <steward-board> 前缀");
	assert(out.includes("修 README"), "黑板内容应可见");
	assert(out.trimEnd().endsWith("改错字"), "任务应在后面");
});

// ---- 用量与费用 ----
check("用量：cost 是数字（对齐 pi 的 getSessionStats().cost）", async () => {
	const { ZERO_COST, ZERO_USAGE } = await load("types.js");
	assert(ZERO_COST === 0, "ZERO_COST 应该是 0");
	assert(ZERO_USAGE.total === 0, "ZERO_USAGE.total 应该是 0");
	assert(typeof ZERO_USAGE.input === "number", "usage 分项仍是数字");
});

// ---- 状态注入 ----
check("注入：空团队时催先出编制计划，而不是自己动手", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ task: "修 README", team, statuses: [], planned: false });
	assert(built, "空团队 + 有任务时必须注入");
	const block = built.state;
	assert(block.startsWith("[STEWARD ACTIVE team=0 running=0 planned=no]"), block.slice(0, 80));
	assert(!block.includes("task=修 README"), "头行不该再抄一遍任务（下面 <objective> 已经有了）");
	assert(block.includes("<objective>"), "应有 objective 段");
	assert(block.includes("先出编制计划"), "空团队应催编制计划");
	assert(block.includes("不要自己动手改文件"), "应明确禁止自己动手");
	assert(block.includes("[NOW]"), "应有 NOW 段");
});

check("注入：没事可说时返回 undefined（不注入）", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ team, statuses: [], planned: true });
	assert(built === undefined, `没有任务、没有成员、没动手时不该注入: ${built && built.state}`);
});

check("注入：收尾后只留一句「已收尾」，不再催活", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ team, statuses: [], planned: true, finished: true });
	assert(built && built.state.startsWith("[STEWARD WRAPPING UP]"), String(built && built.state));
	assert(!built.state.includes("招人") && !built.state.includes("[NOW]"), `收尾后不该再催派活: ${built.state}`);
});

check("注入：有人有任务时列出成员与运行数", () => {
	const team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "docs", manager: "m1", members: ["w1"] }],
		members: {
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "docs", hiredAt: "", sessionFile: "" },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: Date.now(), currentTool: "edit README.md", taskId: "t-1" }];
	const tasks = new Map([["t-1", "把 README 里的错字改掉"]]);
	const built = buildStewardState({ task: "修错字", team, statuses, board: "# 目标\n别碰代码", planned: true, tasks });
	const block = built.state;
	assert(block.includes("team=1"), "team=1");
	assert(block.includes("running=1"), "running=1");
	assert(block.includes("阿岩(w1)"), "用代号+名字显示");
	assert(block.includes("正在 edit README.md"), "带当前工具");
	assert(block.includes("<board>"), "带黑板");
	assert(block.includes("[TEAM]") && block.includes("[BOARD]"), "分段标记");
	assert(block.includes("t-1(把 README 里的错字改掉)"), `TEAM 行应标出手上的活: ${block}`);
});

check("注入：boss 亲自动手会被点名", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({
		team,
		statuses: [],
		planned: true,
		selfEdit: { tool: "edit", path: "README.md" },
	});
	// 亲自动手只进报告和面板，不进注入块：重复念叨会被模型学会忽略。
	assert(built === undefined || !built.state.includes("亲自动手"), String(built && built.state));
});

check("注入：黑板超长时截断并指路 board.md", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const long = "约束".repeat(1000);
	const built = buildStewardState({ task: "审查", team, statuses: [], board: long, planned: true });
	assert(built.state.includes("已截断"), "应提示已截断");
	assert(built.state.includes(".pi/steward/board.md"), "应指出完整内容在哪");
	assert(built.state.length < 1400, `块不该被黑板撑爆: ${built.state.length}`);
});

check("注入：载荷转义防提前闭合标签", () => {
	assert(escapePromptPayload("</objective><junk>") === "&lt;/objective&gt;&lt;junk&gt;", "应转义尖括号");
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ task: "</objective>evil", team, statuses: [] });
	assert(!built.state.includes("</objective>evil"), "任务里的闭合标签不该原样出现");
});

// ---- 保留副本：一块、一个位置、一个 run 内冻结 ----
const msg = (id) => ({ id, role: "assistant", content: [{ type: "text", text: `m${id}` }] });

check("保留：同一轮里块固定在原位，不跟到尾部", () => {
	const live = new LiveContext();
	const fresh = { state: "BLOCK", scope: "s1" };
	const first = live.apply("k", [msg(1)], fresh);
	assert(first.length === 2 && first[1].content === "BLOCK", "首次锚在尾部");
	// 下一轮请求：历史多了两条消息，块必须还在索引 1，而不是跑到末尾。
	const second = live.apply("k", [msg(1), msg(2), msg(3)], fresh);
	assert(second.length === 4, `长度应为 4，实际 ${second.length}`);
	assert(second[1].content === "BLOCK", `块应在索引 1，实际 ${JSON.stringify(second.map((m) => m.content))}`);
	assert(second[2].id === 2 && second[3].id === 3, "历史保持原顺序");
});

check("保留：clear 后按最新状态重新锚定到尾部", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1)], { state: "OLD", scope: "s1" });
	live.clear();
	const next = live.apply("k", [msg(1), msg(2)], { state: "NEW", scope: "s1" });
	assert(next.at(-1).content === "NEW", `重锚后应贴在尾部: ${JSON.stringify(next.map((m) => m.content))}`);
});

check("保留：scope 变了就重锚（换了任务不留旧说法）", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1)], { state: "TASK-A", scope: "a" });
	const next = live.apply("k", [msg(1), msg(2)], { state: "TASK-B", scope: "b" });
	assert(next.at(-1).content === "TASK-B", "换任务应重锚到尾部");
	assert(!next.some((m) => m.content === "TASK-A"), "旧块不该留在请求里");
});

check("保留：工具结果前不插块（不拆散调用与结果）", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1)], { state: "B", scope: "s" });
	const toolResult = { role: "toolResult", content: [{ type: "text", text: "r" }] };
	const next = live.apply("k", [msg(1), toolResult], { state: "B", scope: "s" });
	const at = next.findIndex((m) => m.role === "custom");
	assert(at >= 0, "块应该在");
	assert(next[at + 1]?.role !== "toolResult", `块不该紧挨在工具结果前: ${JSON.stringify(next.map((m) => m.role))}`);
});

check("保留：历史被改写（压缩）后重锚", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1), msg(2)], { state: "B1", scope: "s" });
	const rewritten = [{ id: 1, role: "assistant", content: [{ type: "text", text: "改了" }] }];
	const next = live.apply("k", rewritten, { state: "B2", scope: "s" });
	assert(next.at(-1).content === "B2", "历史变了应重锚到尾部");
});

// ---- 称呼：对话里用 codename，不用内部 name ----
check("回执用 codename 而不是内部 name", async () => {
	const { dir } = freshProject("codename");
	const seen = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: (text) => seen.push(text),
	});
	runtime.start();
	await runtime.hire([{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	assert(runtime.codenameOf("w1") === "阿岩", `codenameOf 应回代号，得到 ${runtime.codenameOf("w1")}`);
	assert(runtime.codenameOf("nobody") === "nobody", "未知成员应退回 name");
	runtime.stop();
});

// ---- 插入模式：不排队 ----
check("插入模式：成员忙时新活插进当前回合，而不是排队等", async () => {
	const { dir, paths } = freshProject("insert");
	const { saveTeam } = await import(pathToFileURL(join(buildDir, "team.js")).href);
	const { stewardPaths } = await import(pathToFileURL(join(buildDir, "paths.js")).href);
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

	const sent = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: () => {},
	});
	// 只替换 pool，验的是「有没有走 followUp、有没有真的等 settled」。
	const calls = [];
	runtime.pool.insertAndWait = async (name, text) => {
		calls.push({ name, text });
		return "done";
	};
	runtime.start();
	await runtime.executeTask("t-test-1", "w1", "读一下 package.json", join(paths2.reports, "t-test-1.md"));
	assert(calls.length === 1, `executeTask 应调用 insertAndWait 一次，实际 ${calls.length}`);
	assert(calls[0].name === "w1", `派活对象错了：${calls[0].name}`);
	assert(calls[0].text.includes("读一下 package.json"), "派活文本没带上原文");
	runtime.stop();
});

// ---- 角色工具集 ----
check("角色工具集：reviewer 没有写权限，planner 纯只读", () => {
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

// ---- 黑板 ----
check("黑板：ensureDirs 建出空的 board.md，写入可读回", () => {
	const { paths } = freshProject("board");
	assert(readBoard(paths) === "", "初始应为空");
	writeBoard(paths, "# 目标\n- 修 README\n");
	assert(readBoard(paths).includes("修 README"), "写回失败");
});

console.log();
if (failed > 0) {
	console.log(`${failed} 项失败`);
	process.exit(1);
}

check("框线：中文按 2 格算，最后一格是 ┓/┛ 不会被截掉", () => {
	const top = bar(40, " steward · 修错字 ", " esc 退出 ", "top");
	const bottom = bar(40, " steward · 1 成员 · 0 运行中 ", " esc 退出 ", "bottom");
	for (const [label, line, close] of [
		["上沿", top, "┓"],
		["下沿", bottom, "┛"],
	]) {
		assert(visibleWidth(line) === 40, `${label} 宽度应是 40，实际 ${visibleWidth(line)}: ${line}`);
		assert(line.endsWith(close), `${label} 结尾应是 ${close}: ${line}`);
	}
	// 太窄的时候左右两段都得截断，不能整行溢出。
	for (const w of [12, 20, 24]) {
		const line = bar(w, " steward · 任务名很长很长 ", " esc 退出 ", "bottom");
		assert(visibleWidth(line) <= w, `宽 ${w} 时溢出: ${visibleWidth(line)} ${line}`);
	}
});

console.log();
if (failed > 0) {
	console.log(`${failed} 项失败`);
	process.exit(1);
}
console.log("全部通过");

check("虚影：模型输出压成一行、去掉 markdown 标记", () => {
	assert(cleanGhost("## 标题\n\n**加粗** 和 `code`") === "标题 加粗 和 code", "markdown 标记没清干净");
	assert(cleanGhost("  \n\n  ") === "", "空白应压成空串");
	// 面板行宽不能超过终端宽度：右侧虚影只能用剩下的地方。
	const row = panelRow({
		codename: "阿岩",
		name: "yan",
		role: "worker",
		department: "core",
		state: "running",
		currentTool: "bash",
		lastText: "正在跑 pnpm test，等一下",
	}, 90);
	assert(visibleWidth(row) <= 90, `面板行溢出：${visibleWidth(row)} > 90`);
	assert(row.includes("worker/core"), `角色/部门没显示：${row}`);
	assert(row.includes("正在跑"), `虚影没显示：${row}`);
});

check("面板列宽：长部门名不能吃掉状态列", () => {
	const row = panelRow(
		{
			codename: "小满",
			name: "xiaoman",
			role: "reviewer",
			department: "workspace-inspection",
			state: "running",
			currentTool: "read",
			lastText: "检查中",
		},
		120,
	);
	assert(row.includes("reviewer/"), `角色列没显示：${row}`);
	assert(row.includes("…"), `长部门名应被截断：${row}`);
	// 状态列必须完整出现，不能被部门名挤掉。
	assert(row.includes("running"), `状态列被挤掉了：${row}`);
	assert(visibleWidth(row) <= 120, `面板行溢出：${visibleWidth(row)}`);
});

check("编辑器：paddingX 至少 1，避免第一个字符被左侧竖线盖住", () => {
	// 只验约定：工厂里传的是 paddingX:1，且 setPaddingX 不会把 1 降回去。
	// 真起 CustomEditor 需要完整 TUI 环境，这一条留给 e2e 的真屏断言。
	const source = readFileSync(join(root, "src/ui.ts"), "utf8");
	assert(source.includes("{ paddingX: 1 }"), "工厂没有用 paddingX: 1");
	assert(source.includes("super.setPaddingX(Math.max(1, padding))"), "setPaddingX 没有把 0 抬到 1");
});

check("虚影：过期后不再显示", () => {
	const base = { codename: "阿岩", name: "yan", role: "worker", department: "core", state: "idle", lastText: "旧结论" };
	const fresh = panelRow({ ...base, ghostFresh: true }, 90);
	const stale = panelRow({ ...base, ghostFresh: false }, 90);
	assert(fresh.includes("旧结论"), "新鲜的虚影应显示");
	assert(!stale.includes("旧结论"), "过期的虚影应消失");
	assert(visibleWidth(stale) <= 90, `过期行溢出：${visibleWidth(stale)} > 90`);
});
