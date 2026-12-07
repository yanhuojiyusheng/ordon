/**
 * 不依赖测试框架的单元自检。
 *
 * 做法：先用 tsc 把 src/ 编到临时目录，再对着编出来的 JS 跑断言。
 * 这样断言跑的是真正会被 pi 加载的那份代码，不需要 tsx / vitest。
 *
 * 加速机制：
 * - 源码指纹构建缓存：对 tsconfig.json、package.json、node_modules 真实路径与 src/ 全量文件算 SHA-256，
 *   命中时直接复用已编好的缓存目录（0.02s 跳过 tsc）；未命中时在独立临时目录编译并原子 rename 发布，
 *   多进程并发互不踩踏。可用 `--no-cache` / `PI_UNIT_NO_CACHE=1` 关闭。
 * - 常驻进程池并行：多域执行时按 LPT（耗时最长的域先派）调度到常驻 worker 进程池，输出按原清单顺序聚合；
 *   单域或 `--serial` / `-j 1` 走进程内零开销串行。
 *
 *   pnpm unit              # 编（带指纹缓存）+ 并行跑（默认精简输出）
 *   pnpm unit -- --verbose # 展开逐条 PASS 与用例内日志（也可用 -v 或 PI_UNIT_VERBOSE=1）
 *   pnpm unit -- --serial  # 串行执行（等价于 -j 1）
 *   node scripts/unit.mjs --skip-build
 */

import { fork } from "node:child_process";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
	abortInflightBuild,
	assertHealthyNodeModules,
	pruneOldBuildCaches,
	resolveNodeModulesDir,
	resolveUnitBuild,
} from "./unit/lib/build-cache.mjs";
import { descendantPids, killDescendantTree } from "./unit/lib/process-tree.mjs";

const selfPath = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const SENTINEL_PREFIX = "\x1e__STEWARD_SUITE_END_";

/** 收口写出最多等这么久让 stdout 把字节交给内核（读者卡死时不无限拖延退出）。 */
const flushGraceMs = () =>
	Number(process.env.PI_UNIT_FLUSH_GRACE_MS) > 0 ? Number(process.env.PI_UNIT_FLUSH_GRACE_MS) : 5_000;
const SENTINEL_SUFFIX = "__\x1e\n";

// Rack 子进程会向成员进程注入 `PI_STEWARD_IN_RACK=1` 防止扩展递归加载；
// 成员在 worktree / 主仓运行 `pnpm unit` 时若继承该变量，扩展入口会直接早退导致全量钩子单测假红。
// 统一在单测入口清理；专门验证防递归的用例（如 rack-routing.mjs）会自行局部设值并在 finally 恢复。
delete process.env.PI_STEWARD_IN_RACK;

// LPT 调度权重（基于实测秒数 × 10）：让耗时最长的功能域先占 worker，压低整体木桶短板。
const SUITE_WEIGHTS = {
	"worktree.mjs": 220,
	"subcommands.mjs": 180,
	"task-model.mjs": 125,
	"task-ledger-persist.mjs": 75,
	"rack-routing.mjs": 63,
	"task-history.mjs": 60,
	"view.mjs": 41,
	"receipt-and-handover.mjs": 35,
	"project-state.mjs": 33,
	"plan-gate.mjs": 22,
	"lifecycle-status.mjs": 20,
	"crash-log.mjs": 19,
	"token-trace.mjs": 19,
	"mode-and-receipt.mjs": 17,
	"plan-lifecycle.mjs": 17,
	"roster-concurrency.mjs": 14,
	"prompts-and-stops.mjs": 14,
	"reload-and-input.mjs": 13,
	"process-tree.mjs": 5,
	"wait-barrier.mjs": 12,
};

const cliArgs = process.argv.slice(2);

/** 常驻 worker 子进程循环：加载一次 context.mjs，按 IPC 指令顺序承接多个功能域。 */
async function runWorkerLoop() {
	if (typeof process.send !== "function") {
		console.error("--worker-loop 仅限 unit.mjs 协调器内部通过 IPC 调用");
		process.exit(1);
	}
	const { state, unsettledCheckEntries } = await import("./unit/lib/context.mjs");
	const envSnapshot = { ...process.env };
	const keepEnvKeys = new Set(["STEWARD_UNIT_BUILD", "PI_UNIT_VERBOSE", "PI_UNIT_CHECK_TIMEOUT_MS", "PI_UNIT_KEEP_TMP", "PI_STEWARD_DISABLE_TMP_CLEANUP", "PI_UNIT_SELF_FAIL"]);
	/** worker 当前正在跑的那个域（供 signal 快照用）。 */
	let activeRun = null;

	const restoreEnv = () => {
		for (const key of Object.keys(process.env)) {
			if (keepEnvKeys.has(key)) continue;
			if (!(key in envSnapshot)) delete process.env[key];
			else if (process.env[key] !== envSnapshot[key]) process.env[key] = envSnapshot[key];
		}
		for (const [key, value] of Object.entries(envSnapshot)) {
			if (keepEnvKeys.has(key)) continue;
			if (process.env[key] !== value) process.env[key] = value;
		}
	};

	process.on("message", async (msg) => {
		if (!msg || typeof msg !== "object") return;
		if (msg.type === "shutdown") {
			process.exit(0);
		}
		if (msg.type === "snapshot") {
			// 协调器收到信号/异常收口时来要一份「当前域已结算多少」的快照：
			// 不主动推进度，只在被问时答一次，正常路径零额外输出。
			const run = activeRun;
			process.send({
				type: "snapshot",
				token: run?.token,
				suite: run?.suite,
				passed: run ? state.passed - run.before.passed : 0,
				failed: run ? state.failed - run.before.failed : 0,
				skipped: run ? state.skipped - run.before.skipped : 0,
			});
			return;
		}
		if (msg.type !== "run") return;
		const { suite, token } = msg;
		const before = { passed: state.passed, failed: state.failed, skipped: state.skipped };
		const beforeUnsettledIds = new Set(unsettledCheckEntries().map((entry) => entry.id));
		activeRun = { suite, token, before };
		try {
			await import(`./unit/${suite}`);
		} catch (error) {
			const errorText = error instanceof Error ? error.stack || error.message : String(error);
			console.error(`FAIL  测试域 ${suite} 顶层异常: ${errorText}`);
			const stats = {
				passed: state.passed - before.passed,
				failed: state.failed - before.failed,
				skipped: state.skipped - before.skipped,
				unsettled: unsettledCheckEntries().filter((entry) => !beforeUnsettledIds.has(entry.id)),
			};
			activeRun = null;
			// 先确认 IPC 送达再退出：直接 process.exit 可能把消息丢掉，协调器就统计不到
			// 这个域抛出前已经结算的 PASS/FAIL/SKIP（旧码正是这样把已完成用例漏计的）。
			process.send({ type: "aborted", suite, token, ...stats, error: errorText }, () => process.exit(1));
			return;
		}
		restoreEnv();
		if (activeRun?.suite === suite) activeRun = null;
		const sentinel = `${SENTINEL_PREFIX}${token}${SENTINEL_SUFFIX}`;
		process.stdout.write(sentinel);
		process.stderr.write(sentinel);
		process.send({
			type: "done",
			suite,
			token,
			passed: state.passed - before.passed,
			failed: state.failed - before.failed,
			skipped: state.skipped - before.skipped,
			// 按 id 判差：同名用例（同域多条或跨域同名）各有各的身份，按名字做集合差会互相抹掉。
			unsettled: unsettledCheckEntries().filter((entry) => !beforeUnsettledIds.has(entry.id)),
		});
	});
	process.send({ type: "ready" });
}

if (cliArgs.includes("--worker-loop")) {
	await runWorkerLoop();
	// 保持事件循环等待 IPC 消息，不继续走协调器路径。
	await new Promise(() => {});
}

function defaultJobsCount() {
	// 单机多核时默认 4 路并发（受限于最长单域 worktree ~22s，4 路已贴近理论下限，同时避免多成员并行跑测把宿主机打爆）。
	const coreCount = Math.max(1, cpus().length || 1);
	return Math.min(4, Math.max(2, Math.floor(coreCount / 2)));
}

function parseCliArgs(args) {
	let help = false;
	let skipBuild = false;
	let noCache = process.env.PI_UNIT_NO_CACHE === "1";
	let verbose = false;
	let jobs;
	const filters = [];

	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--") continue;
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}
		if (arg === "--skip-build") {
			skipBuild = true;
			continue;
		}
		if (arg === "--no-cache") {
			noCache = true;
			continue;
		}
		if (arg === "--verbose" || arg === "-v") {
			verbose = true;
			continue;
		}
		if (arg === "--serial") {
			jobs = 1;
			continue;
		}
		if (arg === "-j" || arg === "--jobs") {
			const next = args[i + 1];
			if (next === undefined) {
				console.error(`参数错误：${arg} 需要一个正整数并发数`);
				process.exit(1);
			}
			jobs = parseJobsValue(next, arg);
			i += 1;
			continue;
		}
		if (arg.startsWith("--jobs=")) {
			jobs = parseJobsValue(arg.slice("--jobs=".length), "--jobs");
			continue;
		}
		if (arg.startsWith("-j") && arg.length > 2) {
			jobs = parseJobsValue(arg.slice(2), "-j");
			continue;
		}
		filters.push(arg);
	}

	if (jobs === undefined) {
		const envJobs = process.env.PI_UNIT_JOBS?.trim();
		jobs = envJobs ? parseJobsValue(envJobs, "PI_UNIT_JOBS") : defaultJobsCount();
	}

	return { help, skipBuild, noCache, verbose, jobs, filters };
}

function parseJobsValue(raw, sourceLabel) {
	if (!/^\d+$/.test(raw) || Number(raw) < 1) {
		console.error(`参数错误：${sourceLabel} 必须是正整数（收到 ${JSON.stringify(raw)}）`);
		process.exit(1);
	}
	return Number(raw);
}

const parsedArgs = parseCliArgs(cliArgs);
if (parsedArgs.help) {
	console.log(`用法: pnpm unit [-- <选项>] [测试域...]

选项:
  -v, --verbose        展开逐条 PASS 与用例内日志（等价于 PI_UNIT_VERBOSE=1）
  -j, --jobs <N>       并行 worker 数量（默认 ${defaultJobsCount()}，等价于 PI_UNIT_JOBS）
  --serial             强制串行执行（等价于 -j 1）
  --no-cache           禁用源码指纹构建缓存，本次强制重新 tsc 编译（等价于 PI_UNIT_NO_CACHE=1）
  --skip-build         跳过 tsc 编译，复用已有构建产物（可配合 STEWARD_UNIT_BUILD）
  -h, --help           显示帮助信息

环境变量:
  PI_UNIT_CHECK_TIMEOUT_MS  单条用例超时阈值（毫秒，默认 60000；设为 0 关闭）
  PI_UNIT_JOBS              并行 worker 数量（正整数）
  PI_UNIT_NO_CACHE          设为 1 禁用源码指纹构建缓存

示例:
  pnpm unit                          # 默认精简模式 + 构建缓存 + 并行跑全量单测
  pnpm unit worktree authz           # 只跑指定功能域
  pnpm unit -- --serial authz        # 串行跑指定功能域
  pnpm unit -- --verbose authz       # 展开指定功能域的完整通过明细`);
	process.exit(0);
}

const { skipBuild, noCache, jobs, filters: rawFilters } = parsedArgs;
if (parsedArgs.verbose) {
	process.env.PI_UNIT_VERBOSE = "1";
}

const nodeModulesDir = resolveNodeModulesDir(root);
assertHealthyNodeModules(nodeModulesDir);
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
	"process-tree.mjs",
	"fault.mjs",
	"cost-view.mjs",
	"task-history.mjs",
	"token-trace.mjs",
];
const domainFiles = readdirSync(new URL("./unit/", import.meta.url)).filter((name) => name.endsWith(".mjs"));
if (domainFiles.length !== suites.length || domainFiles.some((name) => !suites.includes(name))) {
	throw new Error("单测 runner 的功能域清单与 scripts/unit/ 不一致");
}
const requestedSuites = rawFilters.map((arg) => (arg.endsWith(".mjs") ? arg : `${arg}.mjs`));
const unknownFilters = requestedSuites.filter((name) => !suites.includes(name));
if (unknownFilters.length > 0) {
	console.error(`未知测试域：${unknownFilters.join(", ")}\n可选：${suites.map((s) => s.replace(/\.mjs$/, "")).join(", ")}`);
	process.exit(1);
}
const selectedSuites = requestedSuites.length > 0 ? suites.filter((s) => requestedSuites.includes(s)) : suites;
/**
 * 中断汇总（含冷构建期）用的已结算计数。context.mjs 依赖 STEWARD_UNIT_BUILD，
 * 只能等构建完成后再加载，所以这里先落一个占位对象，成功后原地换成 `state` 同一引用。
 */
let counters = { passed: 0, failed: 0, skipped: 0 };

/** 并行池里回报的「已启动但未结算」用例（跨 worker 累积，供收口对账）。按 `域#id` 去重。 */
const unsettledFromPool = new Map();

/**
 * 异常/中断收口用的已结算域记录。正常路径仍然只由 `finishUnitRun` 汇总，
 * 这里只服务于 worker abort、域顶层抛错与信号中断——避免正常/异常两边重复计数。
 * `phase` 区分「完整结束」与「已开始未结束」；已结算的 PASS/FAIL/SKIP 无论域是否跑完都要计上。
 */
const suiteRecords = new Map();
/** 已派发（worker）或已开始 import（串行）的域，用来区分「已开始未结束」与「未开始」。 */
const startedSuites = new Set();
/** 串行路径当前域；信号/异常时用它补记这个域已结算的部分。 */
let runningSuite = null;
let interruptWorkers = async () => {};
/** 异常收口时把已生成但仍压在 resultsBySuite 里的输出放出来；正常路径由结尾统一冲刷。 */
let flushAbnormalOutputs = () => {};
let abnormalStarted = false;

/**
 * 串行路径（单域 / `--serial` / `-j 1`）没有 worker 进程：域直接在 runner 里 import，用例 spawn 的子进程
 * 挂在 runner 自己名下。只收 worker 池等于什么都没收——runner 一退出，这些子进程被 init 收养、继续跑
 * （还占着 stdout/stderr 管道拖住外层命令）。这里复用同一父子关系图 helper 收 runner 的整棵后代，
 * 与并行路径的「先收 worker 后代再杀 worker」保持同一策略；有界轮询后仍活着的作为 WARN 上报，绝不静默放过。
 * 已收掉的子进程会短暂停在僵尸态等 runner 回收，轮询到自然消失即返回。
 */
async function reapRunnerDescendants() {
	const warnings = [];
	const deadline = Date.now() + 300;
	for (;;) {
		const killed = killDescendantTree(process.pid);
		if (killed === 0 && descendantPids(process.pid).length === 0) return warnings;
		if (Date.now() >= deadline) {
			const remaining = descendantPids(process.pid);
			if (remaining.length > 0) {
				warnings.push(`runner 退出前仍有 ${remaining.length} 个后代未收净（${remaining.slice(0, 5).join("、")}）`);
			}
			return warnings;
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** 统一异常收口：先取快照，再打印完整结束/已开始未结束/未开始三类域与已结算计数，最后按非 0 码退出。 */
async function finishAbnormal(status, code) {
	if (abnormalStarted) return;
	abnormalStarted = true;
	// 冷构建期没有 worker，但有编译子进程：先组杀并清掉本次独占的临时编译目录，再汇总。
	const buildWarnings = await abortInflightBuild();
	// 能收到的都先收：并行 worker 在信号到达时回报当前域快照，串行直接用本进程 live state。
	await interruptWorkers();
	// 并行路径的 worker 已连后代一起收掉；串行路径没有任何 worker，只能用这步收 runner 自己名下的子进程。
	const reapWarnings = [...buildWarnings, ...(await reapRunnerDescendants())];
	if (runningSuite && !suiteRecords.has(runningSuite.suite)) {
		const { suite, before } = runningSuite;
		suiteRecords.set(suite, {
			phase: "aborted",
			passed: counters.passed - before.passed,
			failed: counters.failed - before.failed,
			skipped: counters.skipped - before.skipped,
		});
	}
	// 抛出域的原始堆栈/已生成输出不能随 reject 丢掉：先放出来，再打中断汇总。
	flushAbnormalOutputs();
	const records = [...suiteRecords.entries()];
	const doneNames = records.filter(([, stats]) => stats.phase === "done").map(([suite]) => suite);
	const unfinishedNames = records.filter(([, stats]) => stats.phase !== "done").map(([suite]) => suite);
	const passed = records.reduce((sum, [, stats]) => sum + stats.passed, 0);
	const failed = records.reduce((sum, [, stats]) => sum + stats.failed, 0);
	const skipped = records.reduce((sum, [, stats]) => sum + stats.skipped, 0);
	const unrun = Math.max(0, selectedSuites.length - startedSuites.size);
	const listOf = (names) => (names.length ? `（${names.join("、")}）` : "");
	const lines = [
		"",
		...reapWarnings.map((warning) => `WARN  中断收口未完全回收：${warning}`),
		`FAIL  测试运行${status}：已跑完 ${doneNames.length} 个域${listOf(doneNames)}，开始未结束 ${unfinishedNames.length} 个域${listOf(unfinishedNames)}，未跑 ${unrun} 个域`,
		`unit: 中断（${status}）· 已通过 ${passed}，失败 ${failed}，跳过 ${skipped}，未跑 ${unrun} 个域`,
	];
	process.exit(await flushStdoutThenExit(lines, code));
}

const onSignal = (sig) => {
	void finishAbnormal(sig === "SIGINT" ? "收到 SIGINT" : "收到 SIGTERM", sig === "SIGINT" ? 130 : 143);
};
// 用常驻监听而不是 once：once 在首次触发后立刻摘掉监听，libuv 随即恢复信号的默认处置；
// 收口里任何一次真正让出事件循环的 await（组杀编译子进程、冲刷诊断）都可能被随后送达的信号
// 直接杀掉进程，汇总一个字都出不来。幂等由 finishAbnormal 内的 abnormalStarted 保证。
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

// 报告 M14：构建目录要按运行隔离（或按源码内容指纹内容寻址缓存），绝不再把所有并发运行写进同一个固定目录。
// --skip-build 想复用上一次的产物时，用 STEWARD_UNIT_BUILD 指过去。
const cacheBaseDir = process.env.PI_UNIT_CACHE_DIR || tmpdir();
let resolvedBuild;
try {
	resolvedBuild = await resolveUnitBuild({
		root,
		nodeModulesDir,
		skipBuild,
		noCache,
		envBuildDir: process.env.STEWARD_UNIT_BUILD,
		cacheBaseDir,
	});
} catch (error) {
	// 构建被中断时信号收口已在走退出通道，不再把被杀掉的 tsc 当成构建失败二次报告。
	if (!abnormalStarted) {
		// 构建准备失败（--skip-build 无缓存、外部快照不可用、tsc 报错）是确定性错误：
		// 给人一条带操作指引的单行错误，而不是把内部栈直接糊到终端。
		console.error(`unit: 构建产物不可用：${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
	resolvedBuild = null;
}
if (resolvedBuild === null) {
	await new Promise(() => {});
}
const buildDir = resolvedBuild.buildDir;
if (resolvedBuild.ephemeral) {
	process.once("exit", () => {
		rmSync(buildDir, { recursive: true, force: true });
	});
}

process.env.STEWARD_UNIT_BUILD = buildDir;

const { state, check, assert, skip, statusModule, visibleWidth, load, isVerbose, unsettledCheckEntries } =
	await import("./unit/lib/context.mjs");
const probeCheck = check;
const startedAt = Date.now();
counters = state;
/** 多域并行调度：按 LPT（耗时最长优先）喂给常驻 worker 进程池，最终按 selectedSuites 原顺序吐出输出。 */
async function runSuitesInParallel(targetSuites, workerLimit) {
	const queue = [...targetSuites].sort((a, b) => (SUITE_WEIGHTS[b] ?? 10) - (SUITE_WEIGHTS[a] ?? 10));
	const workerCount = Math.min(workerLimit, queue.length);
	const resultsBySuite = new Map();
	const workers = new Set();
	/** worker → 它当前正在跑的 run（供信号快照定位）。 */
	const runs = new Map();
	/** `token -> 快照消息`：信号收口时一次问齐，不推高频进度。 */
	const snapshotsByToken = new Map();
	let nextTokenSeq = 0;
	let shuttingDown = false;
	let aborted = false;
	let outputFlushed = false;

	/** 异常时只放一次输出（含 worker 原始堆栈与各域已生成的行），正常路径复用同一入口。 */
	const flushOutputs = () => {
		if (outputFlushed) return;
		outputFlushed = true;
		for (const suite of targetSuites) {
			const res = resultsBySuite.get(suite);
			if (!res) continue;
			if (res.stdout) process.stdout.write(res.stdout);
			if (res.stderr) process.stderr.write(res.stderr);
		}
	};
	flushAbnormalOutputs = flushOutputs;

	/**
	 * 收掉 worker 池。顺序是关键：先按父子关系图收掉 worker 派生的子进程（用例里 spawn 的那些），
	 * 再 SIGKILL worker 本身；反过来会先断掉父子关系，后代被 init 收养后既没人认领也没 pid 可杀，
	 * 还会继续占着 stdout/stderr 管道拖住外层命令。
	 */
	const killAllWorkers = () => {
		shuttingDown = true;
		for (const worker of workers) {
			if (worker.exitCode !== null || worker.signalCode !== null) continue;
			killDescendantTree(worker.pid);
			try {
				worker.kill("SIGKILL");
			} catch {
				// 忽略已退出子进程
			}
		}
	};
	/** 信号收口：给每个仍在跑的 worker 要一次快照（最多等 300ms），能收到的计数都要计上。 */
	const collectSnapshots = async () => {
		const waiting = [];
		for (const [worker, run] of runs) {
			if (!run || suiteRecords.has(run.suite)) continue;
			waiting.push(run.token);
			try {
				if (worker.connected) worker.send({ type: "snapshot" });
			} catch {
				// 通道已断就当作收不到，下面按 0 记
			}
		}
		const deadline = Date.now() + 300;
		while (waiting.some((token) => !snapshotsByToken.has(token)) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		for (const [, run] of runs) {
			if (!run || suiteRecords.has(run.suite)) continue;
			const snap = snapshotsByToken.get(run.token);
			const out = run.readOutputs?.() ?? { stdout: "", stderr: "" };
			resultsBySuite.set(run.suite, {
				passed: snap?.passed ?? 0,
				failed: snap?.failed ?? 0,
				skipped: snap?.skipped ?? 0,
				stdout: stripSentinels(out.stdout),
				stderr: stripSentinels(out.stderr),
			});
			suiteRecords.set(run.suite, {
				phase: "aborted",
				passed: snap?.passed ?? 0,
				failed: snap?.failed ?? 0,
				skipped: snap?.skipped ?? 0,
			});
		}
	};
	/** 快照只问一次：异常与信号可能同时到达，两边都必须等同一份在途计数，不能谁先到谁杀。 */
	let snapshotsPromise = null;
	const collectOnce = () => (snapshotsPromise ??= collectSnapshots());
	interruptWorkers = async () => {
		shuttingDown = true;
		await collectOnce();
		killAllWorkers();
	};

	try {
		await new Promise((resolveAll, rejectAll) => {
			let remaining = targetSuites.length;

			const abortOnWorkerCrash = async (suite, detail, alreadyReported = false) => {
				if (aborted) return;
				aborted = true;
				// 先收在途域的快照（它们已结算的 PASS/FAIL/SKIP 只在 worker 里），再统一清进程；
				// 收不到的域仍会在 collectSnapshots 里按 0 记「已开始未结束」，不会退化成未跑。
				await collectOnce();
				const res = suite ? resultsBySuite.get(suite) : undefined;
				const captured = `${res?.stdout ?? ""}${res?.stderr ?? ""}`;
				if (!alreadyReported && !captured.includes("FAIL  ")) {
					console.error(`FAIL  测试域 ${suite ?? "(未知)"} 异常终止（${detail}）`);
				}
				killAllWorkers();
				rejectAll(new Error("worker-aborted"));
			};

			for (let i = 0; i < workerCount; i += 1) {
				const workerEnv = {
					...process.env,
					STEWARD_UNIT_BUILD: buildDir,
					PI_STEWARD_DISABLE_TMP_CLEANUP: "1",
				};
				delete workerEnv.PI_STEWARD_IN_RACK;
				const child = fork(selfPath, ["--worker-loop"], {
					cwd: root,
					env: workerEnv,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				});
				workers.add(child);
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");

				let current = null;
				let stdoutBuf = "";
				let stderrBuf = "";

				const dispatchNext = () => {
					if (aborted || shuttingDown) return;
					const suite = queue.shift();
					if (!suite) {
						try {
							if (child.connected) child.send({ type: "shutdown" });
						} catch {
							// 忽略断开的通道
						}
						return;
					}
					nextTokenSeq += 1;
					const token = `${nextTokenSeq}-${Math.random().toString(36).slice(2, 8)}`;
					current = {
						suite,
						token,
						sentinel: `${SENTINEL_PREFIX}${token}${SENTINEL_SUFFIX}`,
						doneMsg: null,
						readOutputs: () => ({ stdout: stdoutBuf, stderr: stderrBuf }),
					};
					runs.set(child, current);
					startedSuites.add(suite);
					child.send({ type: "run", suite, token });
				};

				const tryComplete = () => {
					if (aborted || !current || !current.doneMsg) return;
					const outIdx = stdoutBuf.indexOf(current.sentinel);
					const errIdx = stderrBuf.indexOf(current.sentinel);
					if (outIdx === -1 || errIdx === -1) return;

					const suiteStdout = stdoutBuf.slice(0, outIdx);
					const suiteStderr = stderrBuf.slice(0, errIdx);
					stdoutBuf = stdoutBuf.slice(outIdx + current.sentinel.length);
					stderrBuf = stderrBuf.slice(errIdx + current.sentinel.length);

					const { suite, passed, failed, skipped, unsettled } = current.doneMsg;
					for (const entry of unsettled ?? []) unsettledFromPool.set(`${suite}#${entry.id}`, entry.name);
					resultsBySuite.set(suite, { passed, failed, skipped, stdout: suiteStdout, stderr: suiteStderr });
					suiteRecords.set(suite, { phase: "done", passed, failed, skipped });
					runs.delete(child);
					current = null;
					remaining -= 1;
					if (remaining === 0) {
						shuttingDown = true;
						for (const w of workers) {
							try {
								if (w.connected) w.send({ type: "shutdown" });
							} catch {
								// 忽略已退出
							}
						}
						resolveAll();
						return;
					}
					dispatchNext();
				};

				child.stdout.on("data", (chunk) => {
					stdoutBuf += chunk;
					tryComplete();
				});
				child.stderr.on("data", (chunk) => {
					stderrBuf += chunk;
					tryComplete();
				});
				child.on("message", (msg) => {
					if (!msg || typeof msg !== "object") return;
					if (msg.type === "ready") {
						dispatchNext();
						return;
					}
					if (msg.type === "snapshot") {
						if (msg.token) snapshotsByToken.set(msg.token, msg);
						return;
					}
					if (msg.type === "aborted" && current && msg.token === current.token) {
						current.abortedMsg = msg;
						return;
					}
					if (msg.type === "done" && current && msg.token === current.token) {
						current.doneMsg = msg;
						tryComplete();
					}
				});
				child.on("error", (err) => {
					void abortOnWorkerCrash(current?.suite, `spawn error: ${err.message}`);
				});
				child.on("close", (code, signal) => {
					workers.delete(child);
					runs.delete(child);
					if (shuttingDown || aborted) return;
					const abortedMsg = current?.abortedMsg;
					if (abortedMsg && current) {
						const suite = abortedMsg.suite ?? current.suite;
						for (const entry of abortedMsg.unsettled ?? []) unsettledFromPool.set(`${suite}#${entry.id}`, entry.name);
						resultsBySuite.set(suite, {
							passed: abortedMsg.passed ?? 0,
							failed: abortedMsg.failed ?? 0,
							skipped: abortedMsg.skipped ?? 0,
							stdout: stripSentinels(stdoutBuf),
							stderr: stripSentinels(stderrBuf),
						});
						suiteRecords.set(suite, {
							phase: "aborted",
							passed: abortedMsg.passed ?? 0,
							failed: abortedMsg.failed ?? 0,
							skipped: abortedMsg.skipped ?? 0,
						});
						stdoutBuf = "";
						stderrBuf = "";
						current = null;
						void abortOnWorkerCrash(suite, `code=${code}, signal=${signal}`, true);
						return;
					}
					if (current) {
						// 域已开始但还没汇报过任何结算（如被 SIGKILL）：按 0 记「已开始未结束」，
						// 已生成的部分输出仍挂到 resultsBySuite，统一由异常收口冲刷，不随 reject 丢掉。
						resultsBySuite.set(current.suite, {
							passed: 0,
							failed: 0,
							skipped: 0,
							stdout: stripSentinels(stdoutBuf),
							stderr: stripSentinels(stderrBuf),
						});
						suiteRecords.set(current.suite, { phase: "aborted", passed: 0, failed: 0, skipped: 0 });
					}
					if (current || code !== 0 || signal) {
						void abortOnWorkerCrash(current?.suite, `code=${code}, signal=${signal}`);
					}
				});
			}
		});
	} finally {
		interruptWorkers = async () => {};
		if (workers.size > 0 && !aborted) {
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, 250);
				timer.unref?.();
				const checkDone = () => {
					if (workers.size === 0) {
						clearTimeout(timer);
						resolve();
					}
				};
				for (const w of workers) w.once("close", checkDone);
				checkDone();
			});
		}
		killAllWorkers();
	}

	for (const suite of targetSuites) {
		const res = resultsBySuite.get(suite);
		if (!res) continue;
		state.passed += res.passed;
		state.failed += res.failed;
		state.skipped += res.skipped;
	}
	flushOutputs();
}

function stripSentinels(text) {
	return text.replace(/\x1e__STEWARD_SUITE_END_[^\x1e]*__\x1e\n?/g, "");
}

/**
 * 收口诊断走 `process.stdout` 的有序写出并等它真正落盘，不走 `console.log`、也不用 `writeSync`。
 *
 * 两层坑要同时躲开：
 * - `console.log` 在精简模式下会被 `check()` 换成缓冲区函数（通过用例的日志随之丢弃），
 *   而缺跑恰恰常见于「某条用例忘了 await」：那条 check 停在第一个 await 上，永远走不到
 *   复原 `console.log` 的 finally —— 收口阶段的“条数对不上”就写进缓冲数组，随 exit 一起消失。
 * - `writeSync(1, …)` 在 stdout 已是非阻塞 fd 时（libuv 初始化 pipe 时置 O_NONBLOCK）会抛 EAGAIN，
 *   慢读者 + 大日志下被 catch 吞掉，同样一个字都出不去。
 *
 * 异步 stream 写入会把内容排进 libuv 队列（天然接在前面的输出之后，顺序不乱），
 * 等 write 回调触发才说明这份字节已被内核接收，此时退出才不截断；
 * 读者始终不消费时最多等 PI_UNIT_FLUSH_GRACE_MS（默认 5s）就放行，避免被挂起的用例或卡死的管道拖住进程。
 */
function flushStdoutThenExit(lines, code) {
	if (lines.length === 0) return Promise.resolve(code);
	const text = `${lines.join("\n")}\n`;
	return new Promise((resolve) => {
		let timer;
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(code);
		};
		// 读端已关闭（EPIPE）、写回调报错、读者卡死都只影响这份诊断，绝不改退出码。
		// 监听器不摘：EPIPE 可能先由 write 回调报告、再以 'error' 事件重发一次，摘早了就变成未捕获异常。
		process.stdout.on("error", finish);
		timer = setTimeout(finish, flushGraceMs());
		try {
			process.stdout.write(text, finish);
		} catch {
			finish();
		}
	});
}

let runError;
try {
	if (selectedSuites.length > 1 && jobs > 1) {
		await runSuitesInParallel(selectedSuites, jobs);
	} else {
		for (const suite of selectedSuites) {
			const before = { passed: state.passed, failed: state.failed, skipped: state.skipped };
			startedSuites.add(suite);
			runningSuite = { suite, before };
			await import(`./unit/${suite}`);
			runningSuite = null;
			suiteRecords.set(suite, {
				phase: "done",
				passed: state.passed - before.passed,
				failed: state.failed - before.failed,
				skipped: state.skipped - before.skipped,
			});
		}
	}
} catch (error) {
	runError = error;
	// 串行域顶层抛错：在本进程里已经结算的 PASS/FAIL/SKIP 还在 state 里，
	// 必须把这个「已开始未结束」域的部分计数补进收口记录，否则异常汇总会少计。
	if (runningSuite && !suiteRecords.has(runningSuite.suite)) {
		const { suite, before } = runningSuite;
		suiteRecords.set(suite, {
			phase: "aborted",
			passed: state.passed - before.passed,
			failed: state.failed - before.failed,
			skipped: state.skipped - before.skipped,
		});
		runningSuite = null;
	}
} finally {
	process.off("SIGINT", onSignal);
	process.off("SIGTERM", onSignal);
	if (runError) {
		const status = runError?.message === "worker-aborted" ? "异常终止" : `域异常：${runError instanceof Error ? runError.message : String(runError)}`;
		await finishAbnormal(status, 1);
	}
}

async function finishUnitRun(targetSuites, includeRunnerChecks) {
	if (abnormalStarted) return;
	const { passed, failed, skipped } = state;
	if (process.env.PI_STEWARD_DISABLE_TMP_CLEANUP !== "1") {
		pruneOldBuildCaches(cacheBaseDir, buildDir);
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
	// 「已启动但未结算」单独对账：条数差只管「条数对不对」，管不了「check() 被调用却永远不结束」——
	// 那种用例走不到记账，静态条数与实计数刚好相等，于是忘了 await 的断言会被当成全量通过。
	// （串行/单域读本进程，池里读 worker 回报。）
	// 池里各 worker 的 id 序列都从 1 开始、会跨 worker 撞号，所以键位是 `域#id`：
	// 同域同名多条各是独立 id，不会被并成一条；跨域同名也因域前缀而不混淆。
	const unsettled = [...unsettledFromPool.values(), ...unsettledCheckEntries().map((entry) => entry.name)];
	const lines = [];
	if (isVerbose() || failed > 0 || skipped > 0 || executed !== registered + selfFail || unsettled.length > 0) lines.push("");
	if (unsettled.length > 0) {
		for (const name of unsettled) lines.push(`FAIL  用例已启动但未结算（可能忘了 await）：${name}`);
		lines.push(`unit: ${scopeLabel} · ${unsettled.length} 项未结算（已通过 ${passed}，跳过 ${skipped}，失败 ${failed}）`);
		process.exit(await flushStdoutThenExit(lines, 1));
	}
	if (executed !== registered + selfFail) {
		lines.push(`FAIL  条数对不上：源码注册 ${registered} 条，实际跑了 ${executed} 条（差 ${executed - registered - selfFail}）`);
		process.exit(await flushStdoutThenExit(lines, 1));
	}
	if (failed > 0) {
		lines.push(`unit: ${scopeLabel} · ${passed} 项通过，${skipped} 项跳过，${failed} 项失败（${elapsed}s）`);
		process.exit(await flushStdoutThenExit(lines, 1));
	}
	// R-17：跳过项不能再装在「全部通过」里——环境不够就得看得见。
	if (skipped > 0) {
		lines.push(`unit: ${scopeLabel} · ${passed} 项通过，${skipped} 项跳过（共 ${executed} 项，${elapsed}s）`);
		process.exit(await flushStdoutThenExit(lines, 0));
	}
	lines.push(`unit: ${scopeLabel} · ${passed} 项全部通过（${elapsed}s）`);
	process.exit(await flushStdoutThenExit(lines, 0));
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
