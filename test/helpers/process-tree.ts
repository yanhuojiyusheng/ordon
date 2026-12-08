/**
 * 进程树枚举与整棵后代回收（自 `scripts/unit/lib/process-tree.mjs` 迁移，行为保持不变）。
 *
 * 两处收口需要连孙进程一起收：单条用例超时；Vitest 用例结束后仍残留的探针。
 * 只按直接子进程收不够：夹具常用 `sh -c "… &"` 或包装器再派生一层，中间层一死，
 * 后代就被 init 收养，之后再没有 pid 可杀，还会继承 stdout/stderr 拖住外层命令。
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

export type ChildEnumMode = "proc" | "ps" | "none";

/**
 * 子进程枚举能力：`proc`（Linux 经 `/proc`）、`ps`（其它 POSIX）、`none`（win32）。
 * `STEWARD_UNIT_TEST_CHILD_ENUM` 仅供夹具注入，用来强制走某条分支（尤其 `none`）。
 */
export function childEnumMode(): ChildEnumMode {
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
 * `ps` 的输出只是文本，pid 必须自己校验：`process.kill` 把 `0` 解释成整个进程组、
 * `-1` 解释成全部进程，小数/超界值根本不是可寻址 pid。
 */
function isKillablePid(pid: number): boolean {
	return Number.isSafeInteger(pid) && pid > 0;
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}

/** Linux 下 `/proc/<pid>/stat` 为 `Z`/`X`（僵尸/已死）或已消失（ENOENT）时按已退出判定。 */
function isLinuxDeadOrZombie(pid: number): boolean {
	if (process.platform !== "linux") return false;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const rparen = stat.lastIndexOf(")");
		if (rparen === -1) return false;
		const state = stat.slice(rparen + 2, rparen + 3);
		return state === "Z" || state === "X";
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
}

/** 进程是否仍存活（`kill(pid, 0)` 命中且非 Linux 僵尸态）。 */
export function isProcessAlive(pid: number): boolean {
	if (!isKillablePid(pid)) return false;
	try {
		process.kill(pid, 0);
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
	return !isLinuxDeadOrZombie(pid);
}

/** Linux 下检查进程组是否仍有非僵尸成员：全员成僵尸等 PID 1 回收时 `kill(-pgid, 0)` 仍会成功。 */
function linuxGroupHasLiveMember(pgid: number): boolean {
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
export function isProcessGroupAlive(pgid: number): boolean {
	if (process.platform === "win32" || !isKillablePid(pgid)) return false;
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
	return process.platform === "linux" ? linuxGroupHasLiveMember(pgid) : true;
}

type ParentEdge = readonly [pid: number, ppid: number];

function procParentEdges(): ParentEdge[] {
	const out: ParentEdge[] = [];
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

// `ps` 是外部命令，可能因负载、权限或 PATH 异常卡住：给有限预算，超时由 spawnSync 杀掉。
const PS_TIMEOUT_MS = Number(process.env.PI_UNIT_PS_TIMEOUT_MS) > 0 ? Number(process.env.PI_UNIT_PS_TIMEOUT_MS) : 3_000;

function psParentEdges(): ParentEdge[] {
	// macOS / BSD 没有 /proc；`ps -A -o pid= -o ppid= -o stat=` 在 Linux/macOS/BSD 均可用。
	// 必须剔除本次拉起的 `ps` 自身 pid，否则调用方会误以为还有残留子进程。
	const res = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "stat="], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: PS_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	if (res.error) throw res.error;
	if (res.status !== 0) throw new Error(`ps exited with status ${res.status ?? res.signal}`);
	const selfPsPid = res.pid;
	const out: ParentEdge[] = [];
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
function descendantsOf(rootPid: number, edges: readonly ParentEdge[]): number[] {
	const childrenByParent = new Map<number, number[]>();
	for (const [pid, ppid] of edges) {
		if (!isKillablePid(pid) || !isKillablePid(ppid)) continue;
		if (pid === rootPid || ppid === pid) continue;
		const bucket = childrenByParent.get(ppid);
		if (bucket) bucket.push(pid);
		else childrenByParent.set(ppid, [pid]);
	}
	const out: number[] = [];
	const seen = new Set([rootPid]);
	let frontier = [rootPid];
	for (let depth = 0; depth < MAX_TREE_DEPTH && frontier.length > 0; depth += 1) {
		const next: number[] = [];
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
export function descendantPids(rootPid: number, options: { mode?: ChildEnumMode } = {}): number[] {
	try {
		const mode = options.mode ?? childEnumMode();
		if (mode === "none") return [];
		return descendantsOf(rootPid, mode === "proc" ? procParentEdges() : psParentEdges());
	} catch {
		// 收尾路径上绝不能抛：否则清理临时目录与 exit(1) 会被跳过。
		return [];
	}
}

/**
 * 由深到浅 SIGKILL `rootPid` 的整棵后代树（不含 rootPid 自身）。
 * 由浅到深会先杀中间层，后代被 init 收养后关系断链；所以先取叶子快照再反向开杀。
 */
export function killDescendantTree(rootPid: number, options: { mode?: ChildEnumMode } = {}): number {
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
