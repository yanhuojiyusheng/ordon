import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { BgTaskManager } from "../../src/workflow/bg-tasks.ts";
import { trackTempDir } from "../helpers/fixture.ts";

async function waitForReal(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setImmediate(r));
	}
	throw new Error(`waitForReal timed out after ${timeoutMs}ms`);
}

function readPid(pidFile: string): number {
	if (!existsSync(pidFile)) return 0;
	const raw = readFileSync(pidFile, "utf8").trim();
	const pid = Number(raw);
	return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const end = stat.lastIndexOf(")");
			if (end >= 0) {
				const state = stat.slice(end + 2, end + 3);
				if (state === "Z" || state === "X") return false;
			}
		} catch {
			return false;
		}
	}
	return true;
}

function killGroup(pid: number): void {
	if (pid <= 0) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// Already gone.
	}
}

it("bg_task cancel SIGKILLs a SIGTERM-ignoring descendant after the close fallback settles", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-bg-sigkill-descendant-")));
	const paths = ordonPaths(dir);
	const manager = new BgTaskManager(paths, () => {});
	const leaderPidFile = join(dir, "leader.pid");
	const descendantPidFile = join(dir, "descendant.pid");
	// The outer shell exits on SIGTERM (so the 300ms close fallback settles the record), while the bash descendant
	// keeps the process group and its inherited stdout pipe alive by ignoring SIGTERM.
	const command =
		`echo $$ > ${JSON.stringify(leaderPidFile)}; ` +
		`bash -c 'echo $$ > ${JSON.stringify(descendantPidFile)}; trap "" TERM; sleep 20' & wait`;
	const res = manager.start({ owner: "boss", command, dir, dirLabel: "." });
	let leaderPid = 0;
	let descendantPid = 0;
	try {
		expect(res.ok, res.text).toBe(true);
		const id = res.task!.id;
		await waitForReal(() => readPid(descendantPidFile) > 0 && readPid(leaderPidFile) > 0);
		leaderPid = readPid(leaderPidFile);
		descendantPid = readPid(descendantPidFile);
		expect(descendantPid).not.toBe(leaderPid);
		manager.cancel("boss", id, "test sigterm ignored by descendant");
		await waitForReal(() => Boolean(manager.status("boss", id).task?.finishedAt), 3_000);
		expect(manager.status("boss", id).task?.status).toBe("cancelled");
		expect(pidAlive(descendantPid)).toBe(true);
		await waitForReal(() => !pidAlive(descendantPid), 4_000);
		expect(pidAlive(descendantPid)).toBe(false);
	} finally {
		killGroup(leaderPid);
		if (descendantPid > 0) {
			try {
				process.kill(descendantPid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
		manager.cancelAll("test cleanup");
	}
});

it("bg_task timeout SIGKILLs a process group that ignores SIGTERM without exiting", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-bg-sigkill-timeout-")));
	const paths = ordonPaths(dir);
	const manager = new BgTaskManager(paths, () => {});
	const pidFile = join(dir, "leader.pid");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let pid = 0;
	try {
		const res = manager.start({
			owner: "boss",
			command: `echo $$ > ${JSON.stringify(pidFile)}; trap '' TERM; while :; do sleep 1; done`,
			dir,
			dirLabel: ".",
			timeoutSeconds: 10,
		});
		expect(res.ok, res.text).toBe(true);
		const id = res.task!.id;
		await waitForReal(() => readPid(pidFile) > 0);
		pid = readPid(pidFile);
		await vi.advanceTimersByTimeAsync(10_000);
		await vi.advanceTimersByTimeAsync(500);
		expect(manager.status("boss", id).task?.status).toBe("timed_out");
		expect(pidAlive(pid)).toBe(true);
		await vi.advanceTimersByTimeAsync(1_500);
		await waitForReal(() => !pidAlive(pid), 2_000);
		expect(pidAlive(pid)).toBe(false);
	} finally {
		vi.useRealTimers();
		killGroup(pid);
		manager.cancelAll("test cleanup");
	}
});

it("bg_task cancel drops the SIGKILL escalation once the process group exits on SIGTERM", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-bg-sigkill-clean-")));
	const paths = ordonPaths(dir);
	const manager = new BgTaskManager(paths, () => {});
	const pidFile = join(dir, "leader.pid");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		// Use `exec node` so the single leader process writes its PID only after it is already running (avoiding
		// the macOS `/bin/sh` + `sleep` fork/stdio-pipe race when `setTimeout` is faked) and exits cleanly on SIGTERM.
		const command = `exec ${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 20000)' ${JSON.stringify(pidFile)}`;
		const res = manager.start({
			owner: "boss",
			command,
			dir,
			dirLabel: ".",
		});
		expect(res.ok, res.text).toBe(true);
		const id = res.task!.id;
		await waitForReal(() => readPid(pidFile) > 0);
		manager.cancel("boss", id, "test clean cancel");
		await waitForReal(() => manager.status("boss", id).task?.finishedAt !== undefined, 4_000);
		expect(manager.status("boss", id).task?.status).toBe("cancelled");
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
		manager.cancelAll("test cleanup");
	}
});
