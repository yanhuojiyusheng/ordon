/**
 * Unit test domain for the shared fixtures: path validation and resource reclamation.
 *
 * `trackTempDir` must refuse a relative path, otherwise teardown's `rmSync` would target a same-named directory under
 * the test process cwd and the ownership marker would be stamped there instead of in the caller's temp dir.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { childEnumMode, descendantPids, isProcessAlive, killDescendantTree } from "./process-tree.ts";
import { cleanupTracked, reapTrackedChildren, trackChild, trackRuntime, trackTempDir, waitChildExit } from "./fixture.ts";

it("trackTempDir: rejects a non-absolute path instead of registering it", () => {
	expect(() => trackTempDir("ordon-relative-prefix-"), "a relative path must fail loudly").toThrow(/requires an absolute path/);
});

it("trackTempDir: accepts an absolute temp dir and reclaims it after the test", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-fixture-check-")));
	expect(dir.length > 0 && dir.startsWith(tmpdir())).toBe(true);
});

it("cleanupTracked: keepTempDirs still reports runtime teardown failures and clears the registries", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-fixture-keep-tmp-")));
	let stops = 0;
	trackRuntime({
		stop: () => {
			stops++;
		},
		stopAndWait: async () => {
			throw new Error("boom");
		},
	});
	try {
		await expect(cleanupTracked({ keepTempDirs: true })).rejects.toThrow("runtime teardown failed: boom");
		expect(stops, "the runtime must still be stopped even when temp dirs are kept").toBe(1);
		expect(existsSync(dir), "the temp dir must remain on disk when keepTempDirs is set").toBe(true);

		// Registries must be cleared: a later teardown neither re-reports the old runtime failure nor deletes the preserved dir.
		await expect(cleanupTracked({ keepTempDirs: false })).resolves.toBeUndefined();
		expect(existsSync(dir), "a cleared registry must not reclaim the previously preserved dir").toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Bounded polling for a spawned tree to settle (fixture handshake, not a performance assertion). */
async function pollUntil<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = probe();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return probe();
}

/** Start an unrelated `sh` + background `sleep` tree; returns the shell pid once the grandchild is enumerable. */
async function spawnUnrelatedTree(): Promise<{ shell: ChildProcess; shellPid: number; grandchildPid: number }> {
	const shell = spawn("sh", ["-c", "sleep 30 & wait"], { stdio: "ignore" });
	const shellPid = shell.pid ?? 0;
	const grandchildPid = await pollUntil(() => descendantPids(shellPid).find((pid) => pid !== shellPid));
	if (grandchildPid === undefined) shell.kill("SIGKILL");
	return { shell, shellPid, grandchildPid: grandchildPid ?? 0 };
}

it("reapTrackedChildren: an exited child whose pid was recycled must not signal the unrelated tree", async (ctx) => {
	if (childEnumMode() === "none") {
		ctx.skip("platform has no child-enumeration capability; the recycled-pid path cannot be driven");
		return;
	}
	const { shell, shellPid, grandchildPid } = await spawnUnrelatedTree();
	try {
		expect(grandchildPid > 0, `unrelated grandchild should be enumerable under ${shellPid}`).toBe(true);
		const signalled: number[] = [];
		const killedChild = vi.fn(() => true);
		const killSpy = vi.spyOn(process, "kill").mockImplementation((pid) => {
			signalled.push(Number(pid));
			return true;
		});
		try {
			// Recycled pid: the registered child is long gone, and `shellPid` now belongs to an unrelated process whose
			// starttime cannot match this snapshot. Its exit event was already delivered (exitCode set).
			const recycled = { pid: shellPid, exitCode: 0, signalCode: null, kill: killedChild } as unknown as ChildProcess;
			trackChild(recycled, { pid: shellPid, startTime: "0" });
			reapTrackedChildren();
			// Unknown identity (e.g. a platform without starttime) plus an already exited child: enumeration must be skipped.
			const unknown = { pid: shellPid, exitCode: null, signalCode: "SIGKILL", kill: killedChild } as unknown as ChildProcess;
			trackChild(unknown, null);
			reapTrackedChildren();
		} finally {
			killSpy.mockRestore();
		}
		expect(signalled, `reclamation must not signal descendants of a recycled/unknown pid: ${signalled.join(",")}`).toEqual([]);
		expect(killedChild, "an already exited child must not be signalled again").not.toHaveBeenCalled();
		expect(isProcessAlive(grandchildPid), "the unrelated grandchild must still be alive (stub-only simulation)").toBe(true);
	} finally {
		killDescendantTree(shellPid);
		try {
			shell.kill("SIGKILL");
		} catch {
			// Already gone.
		}
		await waitChildExit(shell);
	}
});

it("reapTrackedChildren: an auto-captured identity still reaps a child whose exit was already reported", async (ctx) => {
	if (process.platform !== "linux") {
		ctx.skip("identity capture is Linux-only; there this branch degrades to skipping the walk");
		return;
	}
	if (childEnumMode() === "none") {
		ctx.skip("child enumeration is forced off; no tree walk can be driven");
		return;
	}
	const { shell, shellPid, grandchildPid } = await spawnUnrelatedTree();
	try {
		expect(grandchildPid > 0, `grandchild should be enumerable under ${shellPid}`).toBe(true);
		const childKill = vi.fn(() => true);
		// Register while unreaped: `trackChild` snapshots the real /proc identity of this very pid.
		const child = { pid: shellPid, exitCode: null, signalCode: null, kill: childKill } as unknown as ChildProcess;
		trackChild(child);
		// The exit event lands after registration: the identity snapshot is what keeps this pid trustworthy.
		// (defineProperty because @types/node declares exitCode readonly; the seam only changes the bookkeeping, not the pid.)
		Object.defineProperty(child, "exitCode", { value: 0, configurable: true, writable: true });
		reapTrackedChildren();
		expect(childKill, "an already exited child must not be signalled again").not.toHaveBeenCalled();
		const gone = await pollUntil(() => (isProcessAlive(grandchildPid) ? undefined : true));
		expect(gone, `the identity-verified enumeration must still reap grandchild ${grandchildPid}`).toBe(true);
	} finally {
		killDescendantTree(shellPid);
		try {
			shell.kill("SIGKILL");
		} catch {
			// Already gone.
		}
		await waitChildExit(shell);
	}
});

it("reapTrackedChildren: a live child and its grandchild are still reaped", async (ctx) => {
	if (childEnumMode() === "none") {
		ctx.skip("platform has no child-enumeration capability; the live-reaping path cannot be driven");
		return;
	}
	const { shell, shellPid, grandchildPid } = await spawnUnrelatedTree();
	try {
		expect(grandchildPid > 0, `grandchild should be enumerable under ${shellPid}`).toBe(true);
		trackChild(shell);
		reapTrackedChildren();
		const shellGone = await pollUntil(() => (isProcessAlive(shellPid) ? undefined : true));
		const grandchildGone = await pollUntil(() => (isProcessAlive(grandchildPid) ? undefined : true));
		expect(shellGone, `live child ${shellPid} must still be reaped`).toBe(true);
		expect(grandchildGone, `grandchild ${grandchildPid} of a live child must still be reaped`).toBe(true);
	} finally {
		killDescendantTree(shellPid);
		try {
			shell.kill("SIGKILL");
		} catch {
			// Already gone.
		}
		await waitChildExit(shell);
	}
});

it("cleanupTracked: awaits exit of signalled tracked children before resolving", async () => {
	const sleeper = trackChild(spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" }));
	expect(sleeper.exitCode === null && sleeper.signalCode === null).toBe(true);
	await cleanupTracked();
	expect(
		sleeper.exitCode !== null || sleeper.signalCode !== null,
		"cleanupTracked must reap tracked children before returning so isolated workers never reparent dying children to PID 1",
	).toBe(true);
});
