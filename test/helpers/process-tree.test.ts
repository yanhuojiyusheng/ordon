import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { childEnumMode, descendantPids, killDescendantTree } from "./process-tree.ts";

/**
 * Unit test domain for the process tree helper.
 *
 * Normal shape: start a `sh` plus its background grandchild `sleep`, verify the descendant graph finds
 * the whole tree and clears it with deepest-first SIGKILL.
 * The synthetic shape for serial interrupt teardown (`PI_UNIT_SIGNAL_FIXTURE_DIR`) belongs to the
 * runner domain and is not mixed in here.
 */

/** Bounded polling until a file lands on disk (fixture handshake, not a performance assertion). */
async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	return existsSync(path);
}

/** Whether the child process is already reaped (a zombie counts as exited: it is merely waiting for its parent to reap it). */
function goneOrZombie(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as { code?: string } | undefined)?.code !== "EPERM";
	}
	if (process.platform !== "linux") return false;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
		return state === "Z" || state === "X";
	} catch {
		return true;
	}
}

/** Bounded polling until the pid really disappears; returns whether it was reaped in the end. */
async function waitGone(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!goneOrZombie(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	return goneOrZombie(pid);
}

it("process-tree helper: finds direct children and grandchildren from the parent-child graph and reaps them deepest-first", async (ctx) => {
	const mode = childEnumMode();
	if (mode === "none") {
		ctx.skip(`platform has no child-enumeration capability (${mode}); tree reaping path disabled`);
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-pt-"));
	const pidFile = join(dir, "grandchild.pid");
	const shell = spawn("sh", ["-c", 'sleep 30 & echo $! > "$1"; wait', "--", pidFile], { stdio: "ignore" });
	const shellPid = shell.pid ?? 0;
	try {
		expect(await waitForFile(pidFile, 10_000), `grandchild pid was not written to disk, cannot verify descendant enumeration: ${pidFile}`).toBeTruthy();
		const raw = readFileSync(pidFile, "utf8");
		const grandchildPid = Number(raw.trim());
		expect(
			Number.isSafeInteger(grandchildPid) && grandchildPid > 0,
			`pid file should contain a positive integer, got ${JSON.stringify(raw)}`,
		).toBeTruthy();
		const descendants = descendantPids(process.pid);
		expect(
			descendants.includes(shellPid),
			`direct child ${shellPid} should appear in the descendant tree: ${descendants.join(",")}`,
		).toBeTruthy();
		expect(
			descendants.includes(grandchildPid),
			`grandchild ${grandchildPid} should appear in the descendant tree: ${descendants.join(",")}`,
		).toBeTruthy();
		killDescendantTree(process.pid);
		expect(await waitGone(grandchildPid, 10_000), `grandchild ${grandchildPid} should be reaped by the deepest-first SIGKILL`).toBeTruthy();
		expect(
			await waitGone(shellPid, 10_000),
			`the intermediate sh ${shellPid} must also be reaped (otherwise its descendants are adopted by init)`,
		).toBeTruthy();
	} finally {
		try {
			process.kill(shellPid, "SIGKILL");
		} catch {
			// Already reaped.
		}
		try {
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
		} catch {
			// Never written or already exited.
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("process-tree helper: ps mode enumerates live children and does not count its own exited ps as a leftover descendant", async (ctx) => {
	if (process.platform === "win32") {
		ctx.skip("Windows has no ps child-enumeration mode");
		return;
	}
	const empty = descendantPids(process.pid, { mode: "ps" });
	expect(
		empty.length === 0,
		`ps mode should return an empty array when no background child exists and must not record the just-exited ps itself as a descendant: ${empty.join(",")}`,
	).toBeTruthy();
	// Positive check: really spawn a live child process, proving the ps command did succeed and did exclude its own pid (so a ps failure returning an empty array cannot fake a green).
	const child = spawn("sleep", ["30"], { stdio: "ignore" });
	const childPid = child.pid ?? 0;
	try {
		expect(Number.isSafeInteger(childPid) && childPid > 0, "should spawn a live child process").toBeTruthy();
		const found = descendantPids(process.pid, { mode: "ps" });
		expect(
			found.length === 1 && found[0] === childPid,
			`ps mode should return exactly the single live child [${childPid}] (excluding ps itself), got [${found.join(",")}]`,
		).toBeTruthy();
	} finally {
		try {
			child.kill("SIGKILL");
		} catch {
			// Already exited.
		}
		await waitGone(childPid, 10_000);
	}
});
