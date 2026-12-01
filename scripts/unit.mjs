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
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const skipBuild = process.argv.includes("--skip-build");
// 报告 M14：构建目录要按运行隔离。以前固定 /tmp/steward-unit，
// 两个人（或 CI 上两个 job）同时跑就会互相删对方的产物，报出莫名其妙的
// "Cannot find module"，看起来像代码坏了。
// --skip-build 想复用上一次的产物时，用 STEWARD_UNIT_BUILD 指过去。
const ownBuildDir = !process.env.STEWARD_UNIT_BUILD && !skipBuild;
const buildDir = process.env.STEWARD_UNIT_BUILD ?? (skipBuild ? join(tmpdir(), "steward-unit") : mkdtempSync(join(tmpdir(), "steward-unit-")));
if (ownBuildDir) {
	process.once("exit", () => {
		rmSync(buildDir, { recursive: true, force: true });
	});
}

if (!skipBuild) {
	execFileSync(
		join(root, "node_modules/.bin/tsc"),
		["--noEmit", "false", "--outDir", buildDir, "--declaration", "false", "--sourceMap", "false"],
		{ cwd: root, stdio: "inherit" },
	);
	for (const dir of ["rules", "personas"]) {
		cpSync(join(root, "src/prompts", dir), join(buildDir, "prompts", dir), { recursive: true });
	}
}

const modulesLink = join(buildDir, "node_modules");
if (!existsSync(modulesLink)) symlinkSync(join(root, "node_modules"), modulesLink, "dir");
process.env.STEWARD_UNIT_BUILD = buildDir;

// 按原有顺序运行各功能域。
const suites = [
	"roster-hire.mjs",
	"board-and-inject.mjs",
	"project-state.mjs",
	"plan-draft.mjs",
	"plan-gate.mjs",
	"plan-lifecycle.mjs",
	"panel-render.mjs",
	"authz.mjs",
	"department.mjs",
	"lifecycle-status.mjs",
	"reload-and-input.mjs",
	"mode-and-receipt.mjs",
	"receipt-and-handover.mjs",
	"suspend-recall.mjs",
	"worktree.mjs",
	"redaction-width.mjs",
	"roster-concurrency.mjs",
	"subcommands.mjs",
	"approval.mjs",
	"prompts-and-stops.mjs",
	"task-model.mjs",
	"crash-log.mjs",
	"view.mjs",
];
const domainFiles = readdirSync(new URL("./unit/", import.meta.url)).filter((name) => name.endsWith(".mjs"));
if (domainFiles.length !== suites.length || domainFiles.some((name) => !suites.includes(name))) {
	throw new Error("单测 runner 的功能域清单与 scripts/unit/ 不一致");
}
for (const suite of suites) await import(`./unit/${suite}`);

const { state, check, assert, statusModule, visibleWidth } = await import("./unit/lib/context.mjs");

// M14：条数必须和实际执行数一致。
// 静态数自己源码里注册了几条，跟「跑了几条」对账 —— 少一条就说明有人忘了 await
// （那样失败的用例会被当成 PASS 静默吞掉，正是报告里的毛病）。
await check("L3：显示宽度与 pi-tui 一致（emoji、变体选择符和 ANSI 不各算一套）", async () => {
	const { displayWidth, clipDisplay } = statusModule;
	for (const text of ["中", "🎉", "👨‍👩‍👧", "1️⃣", "\x1b[31m红\x1b[0m", "e\u0301"]) {
		assert(displayWidth(text) === visibleWidth(text), `宽度要和终端一致：${JSON.stringify(text)}`);
	}
	assert(clipDisplay("中文字很长的预览", 5).length === 3 && displayWidth(clipDisplay("中文字很长的预览", 5)) === 5, "裁切后总宽不超过限额");
});

await check("L1：每个子命令都在 README 的用法表里，wipe/reset 写明是 clear 的兼容名", async () => {
	const source = readFileSync(new URL("../src/extension/steward.ts", import.meta.url), "utf8");
	const block = /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? "";
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const missing = [...block.matchAll(/"([a-z]+)"/g)].map((match) => match[1]).filter((sub) => !readme.includes(`/steward ${sub}`));
	assert(!missing.length, `README 缺这些子命令：${missing.join(", ")}`);
	assert(readme.includes("/steward wipe") && readme.includes("旧名字"), "wipe/reset 要标成 clear 的兼容名");
});

await check("L4：状态锁的回调必须是同步的（async 一 await 就提前解锁）", async () => {
	const source = readFileSync(new URL("../src/project/lock.ts", import.meta.url), "utf8");
	assert(source.includes("run: () => T & NotPromise<T>"), "签名应当用 NotPromise 挡住 async 回调");
	assert(source.includes("type NotPromise<T>"), "要有拒绝 thenable 的类型工具");
	for (const file of ["team/team.ts", "team/approval.ts", "workflow/runtime.ts", "workflow/handover.ts", "workflow/worktree.ts", "project/paths.ts"]) {
		const text = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
		for (const match of text.matchAll(/withStateLock\([^,]+,\s*(async\s*)?\(\)\s*=>/g)) {
			assert(!match[1], `${file} 里不能给 withStateLock 传 async 回调`);
		}
	}
});

const { passed, failed } = state;
const source = [import.meta.url, ...suites.map((suite) => new URL(`./unit/${suite}`, import.meta.url))]
	.map((file) => readFileSync(new URL(file), "utf8")).join("\n");
const registered = (source.match(/^\s*await check\(/gm) ?? []).length;
const executed = passed + failed;
const selfFail = process.env.PI_UNIT_SELF_FAIL === "1" ? 1 : 0;
console.log();
if (executed !== registered + selfFail) {
	console.log(`FAIL  条数对不上：源码注册 ${registered} 条，实际跑了 ${executed} 条（差 ${executed - registered - selfFail}）`);
	process.exit(1);
}
if (failed > 0) {
	console.log(`${passed} 项通过，${failed} 项失败`);
	process.exit(1);
}
console.log(`${passed} 项全部通过`);
