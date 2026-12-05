/**
 * 不依赖测试框架的单元自检。
 *
 * 做法：先用 tsc 把 src/ 编到临时目录，再对着编出来的 JS 跑断言。
 * 这样断言跑的是真正会被 pi 加载的那份代码，不需要 tsx / vitest。
 *
 *   pnpm unit              # 编 + 跑（默认精简输出）
 *   pnpm unit -- --verbose # 展开逐条 PASS 与用例内日志（也可用 -v 或 PI_UNIT_VERBOSE=1）
 *   node scripts/unit.mjs --skip-build
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const tscBin = process.platform === "win32" ? "tsc.cmd" : "tsc";

/**
 * 解析当前工作区可用的 `node_modules` 目录（优先当前目录，缺失时向上回溯主仓或通过
 * `git rev-parse --git-common-dir` 定位主仓 `node_modules`，兼容手工或历史隔离 worktree）。
 */
function resolveNodeModulesDir(startRoot) {
	let cur = startRoot;
	while (true) {
		const candidate = join(cur, "node_modules");
		if (existsSync(join(candidate, ".bin", tscBin))) return candidate;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	try {
		const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd: startRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (commonDir) {
			const candidate = join(dirname(commonDir), "node_modules");
			if (existsSync(join(candidate, ".bin", tscBin))) return candidate;
		}
	} catch {
		// 非 git 目录或 git 不可用时退回默认路径。
	}
	return join(startRoot, "node_modules");
}

const nodeModulesDir = resolveNodeModulesDir(root);
const cliArgs = process.argv.slice(2);
if (cliArgs.includes("-h") || cliArgs.includes("--help")) {
	console.log(`用法: pnpm unit [-- <选项>] [测试域...]

选项:
  -v, --verbose        展开逐条 PASS 与用例内日志（等价于 PI_UNIT_VERBOSE=1）
  --skip-build         跳过 tsc 编译，复用已有构建产物（可配合 STEWARD_UNIT_BUILD）
  -h, --help           显示帮助信息

环境变量:
  PI_UNIT_CHECK_TIMEOUT_MS  单条用例超时阈值（毫秒，默认 60000；设为 0 关闭）

示例:
  pnpm unit                          # 默认精简模式跑全量单测
  pnpm unit worktree authz           # 只跑指定功能域
  pnpm unit -- --verbose authz       # 展开指定功能域的完整通过明细`);
	process.exit(0);
}
const skipBuild = cliArgs.includes("--skip-build");
if (cliArgs.includes("--verbose") || cliArgs.includes("-v")) {
	process.env.PI_UNIT_VERBOSE = "1";
}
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
		join(nodeModulesDir, ".bin", tscBin),
		["--noEmit", "false", "--outDir", buildDir, "--declaration", "false", "--sourceMap", "false"],
		{ cwd: root, stdio: "inherit" },
	);
	for (const dir of ["rules", "personas"]) {
		cpSync(join(root, "src/prompts", dir), join(buildDir, "prompts", dir), { recursive: true });
	}
}

// 复用一个既有 buildDir 时，node_modules 可能已经是链接、甚至是指向已删目标
// 的悬挂链接。这里不能用 existsSync 判「有效」：它在目标不可访问（EACCES）
// 时同样返回 false，于是「本来有效、只是目标暂时没权限」的链接会被误判成
// 悬挂并 rmSync 掉 —— 等于删掉别人建好的依赖目录链接。所以统一用能拿到
// 错误码的 lstat/stat 判定：
//   missing  → 新建链接
//   dangling → 目标确实不存在（ENOENT），链接可以安全删掉重建
//   link     → 指向可访问的目录，原样复用
//   path     → 实体目录，一个字都不动
//   denied   → 目标不可访问（EACCES/EPERM）：绝不删除，报错让人去确认
// 非目录也非链接的占位物（普通文件等）没法当依赖目录用，且沿用旧行为只会在
// 后面爆一句莫名其妙的 "Cannot find module"，所以这里直接报错。
const modulesLink = join(buildDir, "node_modules");
let modulesLinkState = "missing";
try {
	const stats = lstatSync(modulesLink);
	if (stats.isSymbolicLink()) modulesLinkState = "link";
	else if (stats.isDirectory()) modulesLinkState = "path";
	else throw new Error(`${modulesLink} 已存在但不是目录也不指向目录，请先清理后再跑单测`);
} catch (error) {
	// 只有「路径本身不存在」才往下走，权限不足等其它错误照常抛。
	if (error.code !== "ENOENT") throw error;
}
if (modulesLinkState === "link") {
	let target;
	try {
		target = statSync(modulesLink);
	} catch (error) {
		if (error.code === "ENOENT") modulesLinkState = "dangling";
		else if (error.code === "EACCES" || error.code === "EPERM")
			// 目标还在，只是当前进程碰不到：删了这个链接就是丢东西。
			throw new Error(`${modulesLink} 指向的目标暂时无法访问（${error.code}），很可能只是权限问题（目标暂无访问权限，不删除已有链接）。请确认目标目录可读，或先手动处理这个链接再跑单测`);
		else throw error;
	}
	if (target && !target.isDirectory())
		throw new Error(`${modulesLink} 指向的不是目录，请先清理后再跑单测`);
}
if (modulesLinkState === "dangling") rmSync(modulesLink, { force: true });
if (modulesLinkState === "missing" || modulesLinkState === "dangling") {
	symlinkSync(nodeModulesDir, modulesLink, "dir");
}
process.env.STEWARD_UNIT_BUILD = buildDir;
// 自己建的构建目录也打归属标记：正常退出会自己删，被 kill 留下的残骸才能被后台清扫回收。
// 复用外部 STEWARD_UNIT_BUILD 时不动别人的目录。
if (ownBuildDir) {
	try {
		const { markManagedTempDir } = await import(pathToFileURL(join(buildDir, "project/tmp-cleanup.js")).href);
		markManagedTempDir(buildDir);
	} catch {
		// 标记失败不影响单测本身，只是残留目录少了一道自动回收。
	}
}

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
	"department-keys.mjs",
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
	"task-ledger-persist.mjs",
	"task-model.mjs",
	"crash-log.mjs",
	"rack-routing.mjs",
	"wait-barrier.mjs",
	"pause-target.mjs",
	"fire-identity.mjs",
	"view.mjs",
	"cost-view.mjs",
	"task-history.mjs",
	"token-trace.mjs",
];
const domainFiles = readdirSync(new URL("./unit/", import.meta.url)).filter((name) => name.endsWith(".mjs"));
if (domainFiles.length !== suites.length || domainFiles.some((name) => !suites.includes(name))) {
	throw new Error("单测 runner 的功能域清单与 scripts/unit/ 不一致");
}
const flagArgs = new Set(["--", "--skip-build", "--verbose", "-v"]);
const rawFilters = cliArgs.filter((arg) => !flagArgs.has(arg));
const requestedSuites = rawFilters.map((arg) => (arg.endsWith(".mjs") ? arg : `${arg}.mjs`));
const unknownFilters = requestedSuites.filter((name) => !suites.includes(name));
if (unknownFilters.length > 0) {
	console.error(`未知测试域：${unknownFilters.join(", ")}\n可选：${suites.map((s) => s.replace(/\.mjs$/, "")).join(", ")}`);
	process.exit(1);
}
const selectedSuites = requestedSuites.length > 0 ? suites.filter((s) => requestedSuites.includes(s)) : suites;
const { state, check, assert, skip, statusModule, visibleWidth, load, isVerbose } =
	await import("./unit/lib/context.mjs");
const probeCheck = check;
const startedAt = Date.now();
for (const suite of selectedSuites) await import(`./unit/${suite}`);

async function finishUnitRun(targetSuites, includeRunnerChecks) {
	const { passed, failed, skipped } = state;
	if (process.env.PI_STEWARD_DISABLE_TMP_CLEANUP !== "1") {
		try {
			const { sweepStaleTempDirs } = await load("project/tmp-cleanup.js");
			sweepStaleTempDirs({
				maxAgeMs: 30 * 60 * 1000,
				maxDelete: 300,
				maxDurationMs: 300,
				exclude: [buildDir],
			});
		} catch {
			// 清扫异常绝不影响单测结果或退出码。
		}
	}
	const source = [
		...(includeRunnerChecks ? [import.meta.url] : []),
		...targetSuites.map((suite) => new URL(`./unit/${suite}`, import.meta.url)),
	].map((file) => readFileSync(new URL(file), "utf8")).join("\n");
	const registered = (source.match(/^\s*await check\(/gm) ?? []).length;
	const executed = passed + failed + skipped;
	const selfFail = includeRunnerChecks && process.env.PI_UNIT_SELF_FAIL === "1" ? 1 : 0;
	const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
	const scopeLabel = `${targetSuites.length} 个域`;
	if (isVerbose() || failed > 0 || skipped > 0 || executed !== registered + selfFail) {
		console.log();
	}
	if (executed !== registered + selfFail) {
		console.log(`FAIL  条数对不上：源码注册 ${registered} 条，实际跑了 ${executed} 条（差 ${executed - registered - selfFail}）`);
		process.exit(1);
	}
	if (failed > 0) {
		console.log(`unit: ${scopeLabel} · ${passed} 项通过，${skipped} 项跳过，${failed} 项失败（${elapsed}s）`);
		process.exit(1);
	}
	// R-17：跳过项不能再装在「全部通过」里——环境不够就得看得见。
	if (skipped > 0) {
		console.log(`unit: ${scopeLabel} · ${passed} 项通过，${skipped} 项跳过（共 ${executed} 项，${elapsed}s）`);
		process.exit(0);
	}
	console.log(`unit: ${scopeLabel} · ${passed} 项全部通过（${elapsed}s）`);
	process.exit(0);
}

if (requestedSuites.length > 0) {
	await finishUnitRun(selectedSuites, false);
}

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
	// R-17 & 精简输出：显式跳过打 SKIP 行；默认精简模式吞掉通过用例的 PASS 与内部调试日志，
	// 失败时把缓冲日志与 FAIL 一并吐出；PI_UNIT_VERBOSE=1 恢复逐条 PASS 输出。
	// 用别名调用 check，不让探针被 runner 的静态注册数（/^await check\(/）数进去。
	const snapshot = { ...state };
	const prevVerbose = process.env.PI_UNIT_VERBOSE;
	const lines = [];
	const originalLog = console.log;
	console.log = (...args) => lines.push(args.map(String).join(" "));
	try {
		delete process.env.PI_UNIT_VERBOSE;
		await probeCheck("（内部探针）显式跳过的用例", async () => {
			skip("环境不满足（探针）");
		});
		assert(state.skipped === snapshot.skipped + 1, "显式 skip 必须计入 skipped");
		assert(state.passed === snapshot.passed && state.failed === snapshot.failed, "显式 skip 不得计入通过或失败");
		assert(
			lines.some((line) => line.startsWith("SKIP  ")),
			`跳过的用例应打印 SKIP 行（不能是 PASS）：${lines.join(" | ")}`,
		);

		lines.length = 0;
		await probeCheck("（内部探针）精简模式通过用例", async () => {
			console.log("通过时的噪声日志");
		});
		assert(lines.length === 0, `精简模式通过用例不应打印 PASS 或内部日志：${lines.join(" | ")}`);

		lines.length = 0;
		await probeCheck("（内部探针）精简模式失败用例", async () => {
			console.log("失败前的诊断上下文");
			throw new Error("探针断言失败");
		});
		assert(
			lines.includes("失败前的诊断上下文") && lines.some((line) => line.startsWith("FAIL  ") && line.includes("探针断言失败")),
			`精简模式失败时应先吐出缓冲日志再打印 FAIL：${lines.join(" | ")}`,
		);

		lines.length = 0;
		process.env.PI_UNIT_VERBOSE = "1";
		await probeCheck("（内部探针）verbose 模式通过用例", async () => {
			console.log("verbose 实时日志");
		});
		assert(
			lines.includes("verbose 实时日志") && lines.some((line) => line.startsWith("PASS  ")),
			`verbose 模式应保留实时日志与 PASS 行：${lines.join(" | ")}`,
		);

		lines.length = 0;
		delete process.env.PI_UNIT_VERBOSE;
		await probeCheck(
			"（内部探针）单条超时保护",
			async () => {
				console.log("卡死前的缓冲日志");
				await new Promise(() => {});
			},
			{ timeoutMs: 40, exitOnTimeout: false },
		);
		assert(
			lines.includes("卡死前的缓冲日志") &&
				lines.some((line) => line.startsWith("FAIL  （内部探针）单条超时保护:") && line.includes("用例超时")),
			`单条超时应吐出缓冲日志并标 FAIL：${lines.join(" | ")}`,
		);
	} finally {
		// 断言抛错也要复原：否则探针多的计数会带歪后续条数对账，环境变量也会泄露。
		console.log = originalLog;
		if (prevVerbose === undefined) delete process.env.PI_UNIT_VERBOSE;
		else process.env.PI_UNIT_VERBOSE = prevVerbose;
		state.passed = snapshot.passed;
		state.failed = snapshot.failed;
		state.skipped = snapshot.skipped;
	}
});

await finishUnitRun(selectedSuites, true);
