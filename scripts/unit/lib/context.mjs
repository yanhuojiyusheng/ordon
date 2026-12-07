// 共享断言、被测模块和跨域测试夹具。
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { mock } from "node:test";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	pathToFileURL,
} from "node:url";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../..", import.meta.url));
export const buildDir = process.env.STEWARD_UNIT_BUILD;
// 单测默认屏蔽宿主用户的 ~/.pi/steward/config.json、全局崩溃日志与 Rack 递归守卫变量，
// 避免成员在 Rack 内跑单测时扩展入口被 `PI_STEWARD_IN_RACK=1` 静默跳过或污染宿主机；
// 需要测试对应行为的用例显式传路径或局部覆写环境变量。
process.env.PI_STEWARD_GLOBAL_CONFIG ??= "";
process.env.PI_STEWARD_CRASH_LOG ??= "none";
delete process.env.PI_STEWARD_IN_RACK;

export const load = (file) => import(pathToFileURL(join(buildDir, file)).href);
export const { hireMembers, fireMembers, loadTeam, saveTeam, ensureDirs, assertCodename, findCodename, writeBoard, readBoard } =
	await load("team/team.js");
// 测试夹具目录也是本项目的临时产物：建好就打归属标记，进程被 kill 后的残骸才能被后台清扫回收。
export const { markManagedTempDir } = await load("project/tmp-cleanup.js");
export const { stewardPaths, wipeStewardState, taskBodyFile, taskBodyHint, notesFile, createTeamDir, activeTeamFile } =
	await load("project/paths.js");
export const { evaluateHire } = await load("team/hire.js");
export const { toolsForRole, ROLE_TOOLS } = await load("rack/rack-protocol.js");
export const { DEFAULT_CONFIG } = await load("team/types.js");
export const { loadConfig } = await load("project/config.js");
export const statusModule = await load("workflow/status.js");
export const hostModule = await load("rack/host.js");
export const teamModule = await load("team/team.js");
export const { getStatus, setStatus } = teamModule;
export const focusLogModule = await load("tui/focus-log.js");
export const runtimeModule = await load("workflow/runtime.js");
export const { withBoard, StewardRuntime } = runtimeModule;
export const injectModule = await load("workflow/inject.js");
export const { buildStewardState, escapePromptPayload } = injectModule;
export const { LiveContext } = await load("extension/retention.js");
export const { segLine, segWidth, GUTTER } = await load("tui/frame.js");
export const { FOCUS_WINDOW_ROWS } = focusLogModule;
export const { displayWidth } = statusModule;
export const taskPlanModule = await load("workflow/task-plan.js");
export const {
	validatePlanInput,
	planCounts,
	formatPlanReceipt,
	renderPlanTreeLines,
	renderPlanMarkdownSection,
	normalizeStoredPlan,
} = taskPlanModule;
export const uiModule = await load("tui/ui.js");
export const { cleanGhost } = uiModule;
export const { visibleWidth, sliceByColumn } = await import("@earendil-works/pi-tui");
export const { authorize, hireDepartment, locate, applyHire } = await load("team/authz.js");
export const {
	createDepartment,
	appointManager,
	moveInto,
	checkDepartments,
	alignDepartments,
	migrateDirect,
	departmentOf,
	departmentLabel,
	membersOf,
	vacancies,
} = await load("team/department.js");
// M12：子命令解析直接测生产入口（runStewardCommand 就是 registerCommand 里调的那个）
export const { runStewardCommand } = await load("index.js");
export const { upOf: upOfLike } = runtimeModule;
export const { departmentBy: departmentByLike } = await load("team/department.js");
export const { buildBossPrompt, buildTaskStaffingPrompt, BOSS_PROMPT, BOSS_CUSTOM_TEMPLATE, STAFFING_EMPTY_PROMPT } = await load("prompts/boss.js");
export const { rolePrompt, ROLE_PROMPTS } = await load("prompts/roles.js");

export const state = { failed: 0, passed: 0, skipped: 0 };
/**
 * 已启动但尚未结算的用例（id → 用例名）。
 *
 * 条数对账只看「源码里注册了几条 await check」vs「state 里计了几条」，它抓不到
 * 「函数被调用但永远不结算」这种形态（`void check(...)`、或被某个不 resolve 的 await
 * 卡住的用例）：这种用例根本走不到 state.passed++，于是静态条数与实际计数刚好相等，
 * 运行器会当成“全部通过”并发退出码 0。收口时必须额外看这份名单。
 * 用自增 id 而不是用例名做键：同名用例并发（探针喜欢复用同名）不能互相抹掉。
 */
const unsettledChecks = new Map();
let unsettledSeq = 0;
/** 当前未结算用例的 `(id, 名)` 快照：id 才是身份，名字可能同域或跨域重复。 */
export const unsettledCheckEntries = () => [...unsettledChecks].map(([id, name]) => ({ id, name }));
export const isVerbose = () => process.env.PI_UNIT_VERBOSE === "1";
/** 单条用例默认超时（毫秒）：避免单测子进程死锁/死循环静默挂死到外层 900s 空闲超时。 */
export const DEFAULT_CHECK_TIMEOUT_MS = 60_000;

export function resolveCheckTimeoutMs(options) {
	if (typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0) {
		return options.timeoutMs;
	}
	const raw = process.env.PI_UNIT_CHECK_TIMEOUT_MS;
	if (raw !== undefined && raw.trim() !== "") {
		const parsed = Number(raw.trim());
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	return DEFAULT_CHECK_TIMEOUT_MS;
}

function formatTimeoutDuration(ms) {
	if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000}s`;
	if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
	return `${ms}ms`;
}

/**
 * 子进程枚举能力：`proc`（Linux 经 `/proc` 枚举 ppid）、`ps`（其它 POSIX 经 `ps -A -o pid= -o ppid=`）、
 * `none`（win32 无此类枚举手段）。
 *
 * `STEWARD_UNIT_TEST_CHILD_ENUM` 仅供单测夹具注入：用来强制走某一条分支
 * （特别是 `none`），否则「无枚举能力的平台」这条路径在本机永远跑不到，
 * 也就永远发现不了它在硬断言“sleeper 已退出”时必然误红。
 */
export function childEnumMode() {
	const forced = process.env.STEWARD_UNIT_TEST_CHILD_ENUM?.trim();
	if (forced === "none" || forced === "proc" || forced === "ps") return forced;
	if (forced !== undefined && forced !== "" && forced !== "auto") {
		throw new Error(`STEWARD_UNIT_TEST_CHILD_ENUM 只支持 auto/proc/ps/none，实际 ${JSON.stringify(forced)}`);
	}
	if (process.platform === "linux") return "proc";
	if (process.platform === "win32") return "none";
	return "ps";
}

/**
 * 超时提前退出前，尽力结束本进程派生出的整棵子进程树（Linux 经 `/proc` 枚举 ppid，
 * 其它 POSIX 经 `ps` 枚举 ppid；无枚举能力时不做），
 * 防止死锁测试留下的子进程继续占着 stdout/stderr 管道拖住外层 `| tail` 等命令。
 *
 * 只杀直接子进程不够：夹具常常用 `sh -c "… &"`、`&` 后台或包装器再派生一层，
 * 中间层被 SIGKILL 后孙辈会被 init 收养，之后就再也没人认领、没有 pid 可杀，
 * 变成跑完单测仍在驻留的孤儿。所以先建父子关系图算整棵后代树，按「由深到浅」杀：
 * 先从叶子杀起，避免父进程先死导致后代关系断链。
 */
function killChildProcessTree() {
	const myPid = process.pid;
	try {
		const mode = childEnumMode();
		if (mode === "none") return;
		const edges = mode === "proc" ? procParentEdges() : psParentEdges();
		const descendants = descendantsOf(myPid, edges);
		if (descendants.length === 0) return;
		// descendantsOf 已按深度升序返回，反过来就得到「由深到浅」。
		for (const pid of descendants.slice().reverse()) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// 进程可能刚退出或无权访问，忽略。
			}
		}
	} catch {
		// 枚举方式非法（如 STEWARD_UNIT_TEST_CHILD_ENUM=bogus）或 `/proc`/`ps` 不可用时跳过；
		// 本函数在超时退出的收尾路径上，绝不能抛回调用者，否则清理临时目录与 exit(1) 会被跳过。
	}
}

/** 后代层级上限：防止枚举数据异常（pid 环、超深链）把收尾路径拖成无界循环。 */
const MAX_TREE_DEPTH = 64;

/** 按 BFS 展开 `rootPid` 的整棵后代树（不含自身），按深度升序返回；环与超深链在预算内截断。 */
function descendantsOf(rootPid, edges) {
	const childrenByParent = new Map();
	for (const [pid, ppid] of edges) {
		if (!isKillableChildPid(pid) || !isKillableChildPid(ppid)) continue;
		if (pid === rootPid || ppid === pid) continue;
		const bucket = childrenByParent.get(ppid);
		if (bucket) bucket.push(pid);
		else childrenByParent.set(ppid, [pid]);
	}
	const out = [];
	const seen = new Set([rootPid]);
	let frontier = [rootPid];
	for (let depth = 0; depth < MAX_TREE_DEPTH && frontier.length > 0; depth += 1) {
		const next = [];
		for (const parent of frontier) {
			for (const child of childrenByParent.get(parent) ?? []) {
				if (seen.has(child)) continue;
				seen.add(child);
				out.push(child);
				next.push(child);
			}
		}
		frontier = next;
	}
	return out;
}

function procParentEdges() {
	const out = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
			out.push([pid, Number(afterComm.split(" ")[1])]);
		} catch {
			// 进程可能刚退出或无权访问，忽略。
		}
	}
	return out;
}

// `ps` 是外部命令，可能因机器负载、权限或 PATH 异常而卡住：给一个有限预算，
// 超时由 execFileSync 杀掉子进程并抛 ETIMEDOUT，由 killChildProcessTree 的 catch 跳过清理。
// 不设预算时 `ps` 挂起会把超时退出路径一起拖住（外层等不到 exit 1）。
const PS_TIMEOUT_MS = Number(process.env.PI_UNIT_PS_TIMEOUT_MS) > 0 ? Number(process.env.PI_UNIT_PS_TIMEOUT_MS) : 3_000;

/**
 * `ps` 的输出只是文本，pid 必须自己校验：`process.kill` 把 `0` 解释成「本进程所在的整个进程组」、
 * `-1` 解释成「全部可杀进程」，另外小数/超出安全整数范围的值根本不是可寻址 pid。
 * 只收正的安全整数，其余一律丢弃，绝不外传给 `process.kill`。
 */
function isKillableChildPid(pid) {
	return Number.isSafeInteger(pid) && pid > 0;
}

function psParentEdges() {
	// macOS / BSD 没有 /proc；`ps -A -o pid= -o ppid=` 输出与 Linux 上的 `ps` 兼容（两列空白分隔）。
	const raw = execFileSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: PS_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const out = [];
	for (const line of raw.split("\n")) {
		const cols = line.trim().split(/\s+/);
		if (cols.length !== 2) continue;
		const pid = Number(cols[0]);
		if (!isKillableChildPid(pid)) continue;
		out.push([pid, Number(cols[1])]);
	}
	return out;
}

class CheckTimeoutError extends Error {}

/**
 * 用例体的「显式跳过」标记。
 *
 * 以前环境不满足的用例靠 `return` 早退，runner 照样 state.passed++ 并打 PASS，
 * 于是本机跑不了的那几条永远看着“绿”。跳过必须由用例显式声明，
 * 并计入 skipped 而不是 passed。
 *
 * 注意：skip() 不得放进 try/catch——它靠抛 CheckSkip 传递标记，被业务 catch 吞掉
 * 就会被当成正常跑完而记 PASS（skipped 不增），跳过又变回假绿。
 */
class CheckSkip extends Error {}
export const skip = (reason) => {
	throw new CheckSkip(reason);
};
/**
 * 注册一条用例。
 *
 * `fn` 可以是 async（报告 M14：以前不 await，异步用例里的断言抛错会被吞掉，
 * 于是它们永远 PASS）。异步用例的失败也要计入 failed，所以这里 await 它。
 *
 * 默认精简模式：通过的用例不逐条打印 PASS，也不刷进度条（避免 PTY 捕获大量 \r 噪声），
 * 用例内的 console.log 先缓冲并在通过后丢弃；一旦失败，先按原序吐出缓冲日志再打 FAIL，
 * 保留完整排错上下文；SKIP 始终照常显示。
 * 设置 PI_UNIT_VERBOSE=1（或传 --verbose / -v）恢复逐条实时输出。
 *
 * 单条超时保护：默认 60s（可用 `PI_UNIT_CHECK_TIMEOUT_MS` 或 `options.timeoutMs` 覆盖，`0` 关闭）；
 * 超时后立即吐出缓冲日志与失败原因、清理临时目录并终止残留子进程树后以退出码 1 提前结束，
 * 避免无界轮询或子进程死锁把整轮单测拖死。
 */
export const check = async (name, fn, options) => {
	const verbose = isVerbose();
	const timeoutMs = resolveCheckTimeoutMs(options);
	const exitOnTimeout = options?.exitOnTimeout !== false;
	const outerLog = console.log;
	const buffered = [];
	if (!verbose) {
		console.log = (...args) => {
			buffered.push(args);
		};
	}
	let timer;
	const unsettledId = ++unsettledSeq;
	unsettledChecks.set(unsettledId, name);
	try {
		if (timeoutMs > 0) {
			const runPromise = Promise.resolve().then(() => fn());
			// 避免超时后原 Promise 延迟 reject 变成 UnhandledPromiseRejection。
			runPromise.catch(() => {});
			const timeoutPromise = new Promise((_, reject) => {
				timer = setTimeout(() => {
					reject(
						new CheckTimeoutError(
							`用例超时（> ${formatTimeoutDuration(timeoutMs)}，可能存在死循环或未退出子进程；可设 PI_UNIT_CHECK_TIMEOUT_MS 调整或设为 0 关闭）`,
						),
					);
				}, timeoutMs);
			});
			await Promise.race([runPromise, timeoutPromise]);
		} else {
			await fn();
		}
		state.passed++;
		if (verbose) {
			outerLog(`PASS  ${name}`);
		}
	} catch (error) {
		if (error instanceof CheckSkip) {
			state.skipped++;
			outerLog(`SKIP  ${name}: ${error.message}`);
			return;
		}
		state.failed++;
		for (const args of buffered) outerLog(...args);
		outerLog(`FAIL  ${name}: ${error.message}`);
		if (error instanceof CheckTimeoutError && exitOnTimeout) {
			if (!verbose) console.log = outerLog;
			killChildProcessTree();
			cleanupCreatedTempDirs();
			outerLog(`unit: 因单条用例超时提前终止（已通过 ${state.passed}，跳过 ${state.skipped}，失败 ${state.failed}）`);
			process.exit(1);
		}
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		unsettledChecks.delete(unsettledId);
		if (!verbose) console.log = outerLog;
	}
};

export const assert = (cond, message) => {
	if (!cond) throw new Error(message);
};

/**
 * 用 Node 模拟时钟接管该用例内的全局 timer 与 `Date.now()`，返回可精确推进的假时钟。
 *
 * 仓库测试里需要断言定时器节奏时统一走这里，避免用真实 `sleep` 赌墙钟抖动：
 * - `scheduled` 记录每次 `setTimeout`（毫秒数与句柄），用于断言重试间隔；
 * - `cleared` 记录每次 `clearTimeout`，用于断言关闭/ dispose 整撤销；
 * - `tick(ms)` 精确推进，`Date.now()` 同步前进，嵌套定时器按到期时间依次触发。
 *
 * 用例必须在 finally 调 `restore()`：把被替换的全局全部还原并关闭模拟时钟。
 */
export const useMockTimers = ({ now = 1000 } = {}) => {
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	mock.timers.enable({ apis: ["setTimeout", "Date"], now });
	const mockedSetTimeout = globalThis.setTimeout;
	const mockedClearTimeout = globalThis.clearTimeout;
	const scheduled = [];
	const cleared = [];
	globalThis.setTimeout = (fn, ms, ...rest) => {
		const handle = mockedSetTimeout(fn, ms, ...rest);
		scheduled.push({ handle, ms });
		return handle;
	};
	globalThis.clearTimeout = (handle) => {
		cleared.push(handle);
		return mockedClearTimeout(handle);
	};
	return {
		scheduled,
		cleared,
		tick: (ms) => mock.timers.tick(ms),
		restore() {
			globalThis.setTimeout = realSetTimeout;
			globalThis.clearTimeout = realClearTimeout;
			mock.timers.reset();
		},
	};
};

const createdTempDirs = new Set();
function cleanupCreatedTempDirs() {
	if (process.env.PI_UNIT_KEEP_TMP === "1") return;
	for (const dir of [...createdTempDirs]) {
		createdTempDirs.delete(dir);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// 退出清理失败不覆盖测试退出码。
		}
	}
}
if (process.env.PI_UNIT_KEEP_TMP !== "1") {
	process.once("exit", cleanupCreatedTempDirs);
}

/** 每次拿一个干净的项目目录（退出时自动清理）。 */
export const freshProject = (tag) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	markManagedTempDir(dir);
	createdTempDirs.add(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
};

/**
 * 无终端的测试直接批准实际生成的申请，小团队免审时使用入册结果。
 */
export const hireApproved = async (runtime, inputs) => {
	const result = await runtime.hire(inputs);
	const request = result.ok ? undefined : runtime.pendingApproval();
	return request ? runtime.approveHire(request.id) : result;
};

/**
 * 造一份最小花名册：两个部门各一个主管 + 一个工人 + 一个审查。
 * 授权是纯函数，直接喂数据就行，不需要起 rack。
 */
export function fixtureTeam() {
	return {
		version: 1,
		createdAt: new Date().toISOString(),
		root: "/tmp/fixture",
		departments: [
			{ name: "docs", manager: "dm", members: ["dm", "dw"] },
			{ name: "core", manager: "cm", members: ["cm", "cw", "cr"] },
		],
		members: {
			dm: { name: "dm", codename: "达摩", role: "manager", department: "docs", hiredAt: "", sessionFile: "" },
			dw: { name: "dw", codename: "小武", role: "worker", department: "docs", hiredAt: "", sessionFile: "" },
			cm: { name: "cm", codename: "查米", role: "manager", department: "core", hiredAt: "", sessionFile: "" },
			cw: { name: "cw", codename: "小查", role: "worker", department: "core", hiredAt: "", sessionFile: "" },
			cr: { name: "cr", codename: "审阅", role: "reviewer", department: "core", hiredAt: "", sessionFile: "" },
		},
	};
}

/** 去掉注释后再断言：注释里会出现「sendUserMessage」「已派给」这类字样，不该算进实现。 */
export function stripComments(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.filter((line) => !line.trim().startsWith("//"))
		.join("\n");
}

// ---- 交接：部长离任期间的消息落盘，补任后按序交付 ----
export const handoverModule = await load("workflow/handover.js");

// ---------------------------------------------------------------- 并行写：git worktree 隔离
export const wt = await load("workflow/worktree.js");

/** 建一个一次性 git 仓库（带一次提交与一个分支；不是 git 仓库时只建目录；退出时自动清理）。 */
export function freshRepo(tag, withGit = true) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	markManagedTempDir(dir);
	createdTempDirs.add(dir);
	writeFileSync(join(dir, "README.md"), "hello\n");
	if (withGit) {
		wt.git(dir, ["init", "-q", "-b", "main"]);
		wt.git(dir, ["config", "user.email", "t@example.com"]);
		wt.git(dir, ["config", "user.name", "t"]);
		wt.git(dir, ["config", "commit.gpgsign", "false"]);
		wt.git(dir, ["add", "-A"]);
		wt.git(dir, ["commit", "-q", "-m", "init"]);
	}
	return dir;
}

/**
 * 等子进程写出某个信号文件。
 *
 * 三件事必须同时做到，否则用例会挂死到全局超时、或者把失败读成「环境慢」：
 * 1. 子进程早退（退出码/信号）立刻报错，带上已缓存的 stderr 与还剩多少预算；
 * 2. 等不到文件时按 deadline 报错，绝不 `while (!existsSync(...))` 无界自旋；
 * 3. 报错能区分「子进程先死了」「启动慢没赶上」「写错路径」三类现场。
 */
export async function waitForChildFile(path, child, options = {}) {
	const timeoutMs = options.timeoutMs ?? 12_000;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	let seenExit = null;
	const onExit = (code, signal) => {
		seenExit = `${signal ? `signal=${signal}` : `code=${code}`}`;
	};
	child.once("exit", onExit);
	// stderr 只在这里收集，用于失败诊断。不提前挂监听就只能读到还没被 destroy() 抛的缓冲；
	// 挂上 data 监听后流保持流动，子进程崩溃前写的最后一行才不会丢（否则诊断会变成空串）。
	const stderrChunks = [];
	const onStderr = (chunk) => {
		stderrChunks.push(String(chunk));
		if (stderrChunks.length > 32) stderrChunks.splice(0, stderrChunks.length - 32);
	};
	if (child.stderr) child.stderr.on("data", onStderr);
	try {
		while (!existsSync(path)) {
			if (seenExit !== null || child.exitCode !== null || child.signalCode !== null) {
				const why = seenExit ?? `code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}`;
				throw new Error(`子进程先退出了（${why}），没写出 ${label}：${describeChild(child, stderrChunks.join(""), path)}`);
			}
			const left = deadline - Date.now();
			if (left <= 0) {
				throw new Error(`等 ${label} 超时（${timeoutMs}ms）：${describeChild(child, stderrChunks.join(""), path)}`);
			}
			await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
		}
		return readFileSync(path, "utf8");
	} finally {
		child.off("exit", onExit);
		child.stderr?.off("data", onStderr);
	}
}

/** 子进程现场描述：活着就报 pid 与终止状态，死了带退出码、信号与 stderr 尾行。 */
function describeChild(child, stderr, path) {
	const text = stderr.trim();
	const tail = text ? `\n  子进程 stderr（尾 800 字）：${text.slice(-800)}` : "\n  子进程 stderr 为空";
	if (child.exitCode !== null || child.signalCode !== null) {
		return `已退出（code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}，预期文件 ${path}）${tail}`;
	}
	return `仍在运行（pid=${child.pid}，${child.killed ? "已收到终止信号" : "未收到终止信号"}，预期文件 ${path}）${tail}`;
}
