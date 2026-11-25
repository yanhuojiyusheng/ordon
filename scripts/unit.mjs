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
const { withBoard } = await load("runtime.js");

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

check("批次审批：空团队招 3 人算开张", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 3);
	assert(verdict.allowed && !verdict.needsApproval, `空团队首批应免审: ${verdict.reason}`);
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
console.log("全部通过");
