/**
 * Process-tree enumeration and whole-subtree reaping (migrated from `scripts/unit/lib/process-tree.mjs`, behaviour unchanged).
 *
 * Two shutdown paths need grandchildren reaped too: a single case timing out; probes still alive after a Vitest case ends.
 * Reaping only direct children is not enough: fixtures commonly run `sh -c "… &"` or spawn another layer through a wrapper,
 * and once the middle layer dies its descendants are adopted by init -- no pid left to kill -- while they still hold stdout/stderr
 * and keep the outer command hanging.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

export type ChildEnumMode = "proc" | "ps" | "none";

/**
 * Child-enumeration capability: `proc` (Linux via `/proc`), `ps` (other POSIX), `none` (win32).
 * `STEWARD_UNIT_TEST_CHILD_ENUM` exists only for fixtures to force a given branch (especially `none`).
 */
export function childEnumMode(): ChildEnumMode {
	const forced = process.env.STEWARD_UNIT_TEST_CHILD_ENUM?.trim();
	if (forced === "none" || forced === "proc" || forced === "ps") return forced;
	if (forced !== undefined && forced !== "" && forced !== "auto") {
		throw new Error(`STEWARD_UNIT_TEST_CHILD_ENUM only supports auto/proc/ps/none, got ${JSON.stringify(forced)}`);
	}
	if (process.platform === "linux") return "proc";
	if (process.platform === "win32") return "none";
	return "ps";
}

/**
 * `ps` output is just text, so pids must be validated here: `process.kill` reads `0` as the whole process group and
 * `-1` as every process, while fractional / out-of-range values are not addressable pids at all.
 */
function isKillablePid(pid: number): boolean {
	return Number.isSafeInteger(pid) && pid > 0;
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}

/** On Linux, treat `/proc/<pid>/stat` as `Z`/`X` (zombie/dead) or gone (ENOENT) as exited. */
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

/** Whether the process is still alive (`kill(pid, 0)` succeeds and it is not a Linux zombie). */
export function isProcessAlive(pid: number): boolean {
	if (!isKillablePid(pid)) return false;
	try {
		process.kill(pid, 0);
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
	return !isLinuxDeadOrZombie(pid);
}

/** On Linux, check whether the process group still has a non-zombie member: while all are zombies awaiting PID 1 reaping, `kill(-pgid, 0)` still succeeds. */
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
				// The process may have just exited or be inaccessible; ignore.
			}
		}
		return false;
	} catch {
		return true;
	}
}

/** Whether the process group still has a live member (Linux excludes groups left with only zombies). */
export function isProcessGroupAlive(pgid: number): boolean {
	if (process.platform === "win32" || !isKillablePid(pgid)) return false;
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
	return process.platform === "linux" ? linuxGroupHasLiveMember(pgid) : true;
}

type ProcEntry = {
	readonly pid: number;
	readonly ppid: number;
	/** `/proc/<pid>/stat` starttime, when the enumeration source provides it (Linux `proc` mode). */
	readonly startTime?: string;
};

/** `/proc/<pid>/stat` parses as `pid (comm) state ppid …`; field 22 (`starttime`) is index 19 after stripping `pid (comm) `. */
const STARTTIME_FIELD = 19;

/** Read the post-`comm` fields of `/proc/<pid>/stat`; `undefined` when the process is gone or inaccessible. */
function linuxStatFields(pid: number): string[] | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const rparen = stat.lastIndexOf(")");
		if (rparen === -1) return undefined;
		return stat.slice(rparen + 2).split(" ");
	} catch {
		return undefined;
	}
}

/**
 * A process's OS-level identity: pid plus its start time in clock ticks since boot.
 * Starttime survives for the whole lifetime of that pid *instance* and differs for every recycled pid, so it can tell
 * an original child apart from an unrelated process that inherited the same pid later.
 */
export interface ProcessIdentity {
	readonly pid: number;
	readonly startTime: string;
}

/** Snapshot a live process's identity; `undefined` on non-Linux platforms (no cheap, race-free equivalent) or when gone. */
export function captureProcessIdentity(pid: number): ProcessIdentity | undefined {
	if (process.platform !== "linux" || !isKillablePid(pid)) return undefined;
	const startTime = linuxStatFields(pid)?.[STARTTIME_FIELD];
	if (startTime === undefined || !/^\d+$/.test(startTime)) return undefined;
	return { pid, startTime };
}

/**
 * Whether `pid` is still the exact process instance described by `snapshotStartTime`; a recycled pid has a different
 * starttime, and an unavailable snapshot (no starttime source) never counts as a match.
 */
export function isSameProcessInstance(pid: number, snapshotStartTime: string | undefined): boolean {
	return snapshotStartTime !== undefined && linuxStatFields(pid)?.[STARTTIME_FIELD] === snapshotStartTime;
}

function procParentEdges(): ProcEntry[] {
	const out: ProcEntry[] = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		const fields = linuxStatFields(pid);
		if (fields === undefined) continue;
		if (fields[0] === "Z" || fields[0] === "X") continue;
		const ppid = Number(fields[1]);
		const startTime = fields[STARTTIME_FIELD];
		out.push(startTime !== undefined && /^\d+$/.test(startTime) ? { pid, ppid, startTime } : { pid, ppid });
	}
	return out;
}

// `ps` is an external command that can stall on load, permissions or a broken PATH: give it a bounded budget and let spawnSync kill it on timeout.
const PS_TIMEOUT_MS = Number(process.env.PI_UNIT_PS_TIMEOUT_MS) > 0 ? Number(process.env.PI_UNIT_PS_TIMEOUT_MS) : 3_000;

function psParentEdges(): ProcEntry[] {
	// macOS / BSD have no /proc; `ps -A -o pid= -o ppid= -o stat=` works on Linux/macOS/BSD alike.
	// Drop the pid of the `ps` we just spawned, otherwise callers think child processes are still lingering.
	const res = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "stat="], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: PS_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	if (res.error) throw res.error;
	if (res.status !== 0) throw new Error(`ps exited with status ${res.status ?? res.signal}`);
	const selfPsPid = res.pid;
	const out: ProcEntry[] = [];
	for (const line of (res.stdout ?? "").split("\n")) {
		const cols = line.trim().split(/\s+/);
		if (cols.length < 2) continue;
		const pid = Number(cols[0]);
		const stat = cols[2] ?? "";
		if (!isKillablePid(pid) || pid === selfPsPid) continue;
		if (stat.startsWith("Z") || stat.startsWith("X")) continue;
		out.push({ pid, ppid: Number(cols[1]) });
	}
	return out;
}

/** Descendant depth cap: keep anomalous enumeration data (pid cycles, very deep chains) from turning the shutdown path into an unbounded loop. */
const MAX_TREE_DEPTH = 64;

/** Expand `rootPid`'s whole descendant tree breadth-first (excluding itself) in ascending depth order; cycles and over-deep chains are cut at the budget. */
function descendantsOf(rootPid: number, edges: readonly ProcEntry[]): number[] {
	const childrenByParent = new Map<number, number[]>();
	for (const { pid, ppid } of edges) {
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

/** Collect the pids of `rootPid`'s whole descendant tree (ascending depth); returns an empty array when enumeration is unavailable or fails, and never throws back to the caller. */
export function descendantPids(rootPid: number, options: { mode?: ChildEnumMode } = {}): number[] {
	try {
		const mode = options.mode ?? childEnumMode();
		if (mode === "none") return [];
		return descendantsOf(rootPid, mode === "proc" ? procParentEdges() : psParentEdges());
	} catch {
		// Nothing on the shutdown path may throw: otherwise temp-dir cleanup and exit(1) get skipped.
		return [];
	}
}

/**
 * SIGKILL `rootPid`'s whole descendant tree from the deepest level up (excluding rootPid itself).
 * Shallow-first would kill the middle layers first, and once descendants are adopted by init the chain is broken; so snapshot the leaves first, then kill in reverse.
 *
 * When `identity` is given, the pid is only trusted while it still is the same process instance: a recycled pid (and the
 * unrelated tree hanging off it) is left alone. Right before each signal the descendant's starttime is re-checked against
 * the same snapshot, so a subtree member that was reaped and recycled in between is skipped too.
 */
export function killDescendantTree(
	rootPid: number,
	options: { mode?: ChildEnumMode; identity?: ProcessIdentity } = {},
): number {
	try {
		const mode = options.mode ?? childEnumMode();
		if (mode === "none" || !isKillablePid(rootPid)) return 0;
		const entries = mode === "proc" ? procParentEdges() : psParentEdges();
		const expected = options.identity;
		if (expected !== undefined) {
			// Same-snapshot check: if the pid was recycled between registration and teardown, its starttime differs here.
			// `ps` mode carries no starttime, so there it falls back to a direct `/proc` read (Linux only).
			const actualStartTime =
				mode === "proc"
					? entries.find((entry) => entry.pid === rootPid)?.startTime
					: captureProcessIdentity(rootPid)?.startTime;
			if (actualStartTime === undefined || actualStartTime !== expected.startTime) return 0;
		}
		const startTimeByPid = new Map<number, string>();
		if (mode === "proc") {
			for (const entry of entries) if (entry.startTime !== undefined) startTimeByPid.set(entry.pid, entry.startTime);
		}
		const descendants = descendantsOf(rootPid, entries);
		let killed = 0;
		for (const pid of descendants.slice().reverse()) {
			if (mode === "proc") {
				const expectedStartTime = startTimeByPid.get(pid);
				if (!isSameProcessInstance(pid, expectedStartTime)) continue;
			}
			// Residual race: between this starttime re-check and the `kill(2)` call a process that was reaped and recycled
			// in that microsecond window would still be hit. Closing it fully needs pidfd_open + pidfd_send_signal
			// (Linux >= 5.1) or waitid(WNOWAIT), which the fixture deliberately does not adopt; the window is tiny and
			// only the snapshot's own descendants are ever signalled.
			try {
				process.kill(pid, "SIGKILL");
				killed += 1;
			} catch {
				// The process may have just exited or be inaccessible; ignore.
			}
		}
		return killed;
	} catch {
		// Nothing on the shutdown path may throw: otherwise temp-dir cleanup and exit(1) get skipped.
		return 0;
	}
}
