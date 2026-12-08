/**
 * 进程树枚举与整棵后代收尾。
 *
 * 单测引擎有两处「信号/超时收口」需要连孙进程一起收：
 *  1. 单条用例超时：用例自己 spawn 的子进程及其后代（context.mjs）；
 *  2. 中断 runner：worker 进程是常驻的，用例在 worker 里又派生了子进程，只 SIGKILL worker
 *     会把它们全部留给 init（unit.mjs 的 killAllWorkers）。
 *
 * 只按直接子进程收是不够的：夹具常用 `sh -c "… &"`、后台作业或包装器再派生一层，
 * 中间层一死，后代就被 init 收养，之后再没有 pid 可杀，成为跑完仍在驻留的孤儿
 * （还会继承 stdout/stderr 管道，把外层 `| tail` 拖住）。
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

/**
 * 子进程枚举能力：`proc`（Linux 经 `/proc` 枚举 ppid）、`ps`（其它 POSIX 经 `ps -A -o pid= -o ppid= -o stat=`）、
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
 * `ps` 的输出只是文本，pid 必须自己校验：`process.kill` 把 `0` 解释成「本进程所在的整个进程组」、
 * `-1` 解释成「全部可杀进程」，另外小数/超出安全整数范围的值根本不是可寻址 pid。
 * 只收正的安全整数，其余一律丢弃，绝不外传给 `process.kill`。
 */
function isKillablePid(pid) {
	return Number.isSafeInteger(pid) && pid > 0;
}

/** Linux 下 `/proc/<pid>/stat` 为 `Z`/`X`（僵尸/已死）或已消失（ENOENT）时按已退出判定。 */
function isLinuxDeadOrZombie(pid) {
	if (process.platform !== "linux") return false;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const rparen = stat.lastIndexOf(")");
		if (rparen === -1) return false;
		const state = stat.slice(rparen + 2, rparen + 3);
		return state === "Z" || state === "X";
	} catch (error) {
		return error?.code === "ENOENT";
	}
}

/** 进程是否仍存活（`kill(pid, 0)` 命中且非 Linux 僵尸态）。 */
export function isProcessAlive(pid) {
	if (!isKillablePid(pid)) return false;
	try {
		process.kill(pid, 0);
	} catch (error) {
		return error?.code === "EPERM";
	}
	return !isLinuxDeadOrZombie(pid);
}

/** Linux 下检查进程组是否仍有非僵尸成员：全员成僵尸等 PID 1 回收时 `kill(-pgid, 0)` 仍会返回成功。 */
function linuxGroupHasLiveMember(pgid) {
	try {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const rparen = stat.lastIndexOf(")");
				if (rparen === -1) continue;
				const fields = stat.slice(rparen + 2).split(" ");
				if (fields[0] === "Z" || fields[0] === "X") continue;
				if (Number(fields[2]) === pgid) return true;
			} catch {
				// 进程可能刚退出或无权访问，忽略。
			}
		}
		return false;
	} catch {
		return true;
	}
}

/** 进程组是否仍有存活成员（Linux 排除仅剩僵尸态的组）。 */
export function isProcessGroupAlive(pgid) {
	if (process.platform === "win32" || !isKillablePid(pgid)) return false;
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		return error?.code === "EPERM";
	}
	return process.platform === "linux" ? linuxGroupHasLiveMember(pgid) : true;
}

function procParentEdges() {
	const out = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const rparen = stat.lastIndexOf(")");
			if (rparen === -1) continue;
			const fields = stat.slice(rparen + 2).split(" ");
			if (fields[0] === "Z" || fields[0] === "X") continue;
			out.push([pid, Number(fields[1])]);
		} catch {
			// 进程可能刚退出或无权访问，忽略。
		}
	}
	return out;
}

// `ps` 是外部命令，可能因机器负载、权限或 PATH 异常而卡住：给一个有限预算，
// 超时由 spawnSync 杀掉子进程并返回 ETIMEDOUT，由调用方的 catch 跳过清理。
// 不设预算时 `ps` 挂起会把超时退出路径一起拖住（外层等不到 exit 1）。
const PS_TIMEOUT_MS = Number(process.env.PI_UNIT_PS_TIMEOUT_MS) > 0 ? Number(process.env.PI_UNIT_PS_TIMEOUT_MS) : 3_000;

function psParentEdges() {
	// macOS / BSD 没有 /proc；`ps -A -o pid= -o ppid= -o stat=` 在 Linux/macOS/BSD 均可用。
	// 用 `spawnSync` 拿到本次拉起的 `ps` 自身 pid：枚举 `process.pid` 的后代时必须把它剔除，
	// 否则 `ps` 会把自己记进快照、让调用方误以为还有残留子进程。兼容只有两列（pid ppid）的测试桩输出。
	const res = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "stat="], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: PS_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	if (res.error) throw res.error;
	if (res.status !== 0) throw new Error(`ps exited with status ${res.status ?? res.signal}`);
	const selfPsPid = res.pid;
	const out = [];
	for (const line of (res.stdout ?? "").split("\n")) {
		const cols = line.trim().split(/\s+/);
		if (cols.length < 2) continue;
		const pid = Number(cols[0]);
		const stat = cols[2] ?? "";
		if (!isKillablePid(pid) || pid === selfPsPid) continue;
		if (stat.startsWith("Z") || stat.startsWith("X")) continue;
		out.push([pid, Number(cols[1])]);
	}
	return out;
}

/** 后代层级上限：防止枚举数据异常（pid 环、超深链）把收尾路径拖成无界循环。 */
const MAX_TREE_DEPTH = 64;

/** 按 BFS 展开 `rootPid` 的整棵后代树（不含自身），按深度升序返回；环与超深链在预算内截断。 */
function descendantsOf(rootPid, edges) {
	const childrenByParent = new Map();
	for (const [pid, ppid] of edges) {
		if (!isKillablePid(pid) || !isKillablePid(ppid)) continue;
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

/** 收集 `rootPid` 的整棵后代树 pid（按深度升序）；无枚举能力或枚举失败返回空数组，绝不抛回调用者。 */
export function descendantPids(rootPid, options = {}) {
	try {
		const mode = options.mode ?? childEnumMode();
		if (mode === "none") return [];
		return descendantsOf(rootPid, mode === "proc" ? procParentEdges() : psParentEdges());
	} catch {
		// 枚举方式非法（如 STEWARD_UNIT_TEST_CHILD_ENUM=bogus）或 `/proc`/`ps` 不可用时跳过；
		// 本函数在收尾路径上，绝不能抛回调用者，否则清理临时目录与 exit(1) 会被跳过。
		return [];
	}
}

/**
 * 由深到浅 SIGKILL `rootPid` 的整棵后代树（含 rootPid 自身？否：调用方自己决定对 rootPid 的处理）。
 *
 * 顺序由浅到深会先杀掉中间层，后代被 init 收养后关系断链、pid 也就丢了；所以先取叶子的快照，
 * 再反向开杀。返回实际被送达信号的 pid 数，便于调用方判断「有没有留下收不掉的东西」。
 */
export function killDescendantTree(rootPid, options = {}) {
	const descendants = descendantPids(rootPid, options);
	let killed = 0;
	for (const pid of descendants.slice().reverse()) {
		try {
			process.kill(pid, "SIGKILL");
			killed += 1;
		} catch {
			// 进程可能刚退出或无权访问，忽略。
		}
	}
	return killed;
}
