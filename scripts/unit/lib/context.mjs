// 共享断言、被测模块和跨域测试夹具。
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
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
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../..", import.meta.url));
export const buildDir = process.env.STEWARD_UNIT_BUILD;
// 单测默认屏蔽宿主用户的 ~/.pi/steward/config.json 与全局崩溃日志，避免污染宿主机；
// 需要测试全局配置合并或崩溃日志的用例显式传路径或覆写环境变量。
process.env.PI_STEWARD_GLOBAL_CONFIG ??= "";
process.env.PI_STEWARD_CRASH_LOG ??= "none";

export const load = (file) => import(pathToFileURL(join(buildDir, file)).href);
export const { hireMembers, fireMembers, loadTeam, saveTeam, ensureDirs, assertCodename, findCodename, writeBoard, readBoard } =
	await load("team/team.js");
// 测试夹具目录也是本项目的临时产物：建好就打归属标记，进程被 kill 后的残骸才能被后台清扫回收。
export const { markManagedTempDir } = await load("project/tmp-cleanup.js");
export const { stewardPaths, wipeStewardState } = await load("project/paths.js");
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
export const { buildBossPrompt, BOSS_RULES, DEFAULT_BOSS_PERSONA } = await load("prompts/boss.js");
export const { rolePrompt, DEFAULT_ROLE_PERSONAS } = await load("prompts/roles.js");

export const state = { failed: 0, passed: 0, skipped: 0 };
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
 * 超时提前退出前，尽力结束本进程直接派生、仍未退出的子进程（Linux 经 `/proc` 枚举 ppid），
 * 防止死锁测试留下的子进程继续占着 stdout/stderr 管道拖住外层 `| tail` 等命令。
 */
function killDirectChildren() {
	if (process.platform !== "linux") return;
	try {
		const myPid = process.pid;
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			const pid = Number(entry);
			if (pid === myPid) continue;
			try {
				const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
				const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
				const ppid = Number(afterComm.split(" ")[1]);
				if (ppid === myPid) process.kill(pid, "SIGKILL");
			} catch {
				// 进程可能刚退出或无权访问，忽略。
			}
		}
	} catch {
		// /proc 不可用时跳过。
	}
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
 * 超时后立即吐出缓冲日志与失败原因、清理临时目录并终止残留直接子进程后以退出码 1 提前结束，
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
			killDirectChildren();
			cleanupCreatedTempDirs();
			outerLog(`unit: 因单条用例超时提前终止（已通过 ${state.passed}，跳过 ${state.skipped}，失败 ${state.failed}）`);
			process.exit(1);
		}
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (!verbose) console.log = outerLog;
	}
};

export const assert = (cond, message) => {
	if (!cond) throw new Error(message);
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

export async function waitForChildFile(path, child) {
	const deadline = Date.now() + 12_000;
	while (!existsSync(path)) {
		if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) {
			throw new Error(`子进程未写出 ${path}（${child.exitCode ?? child.signalCode ?? "超时"}）`);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return readFileSync(path, "utf8");
}
