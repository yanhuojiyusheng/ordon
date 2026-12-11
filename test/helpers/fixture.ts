/**
 * Test fixtures and resource reclamation.
 *
 * The era of every test cleaning up after itself with `try/finally` is over: temp dirs, started
 * runtimes and spawned child processes are all registered here, and `afterEach` finishes the job
 * uniformly (stop runtimes, then kill the child process trees, finally delete the temp dirs);
 * anything missed is still caught by the reaper. Temp dirs are also stamped with this project's
 * ownership marker so leftovers from a killed process can be recognised by the background sweeper.
 */

import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach } from "vitest";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { markManagedTempDir } from "../../src/project/tmp-cleanup.ts";
import { killDescendantTree } from "./process-tree.ts";

const tempDirs = new Set<string>();
const runtimes = new Set<{ stop(): void; stopAndWait(): Promise<void> }>();
const children = new Set<ChildProcess>();

/**
 * Register a temp dir: stamp it with the ownership marker, and delete it recursively once the test
 * ends (the site is preserved when `PI_UNIT_KEEP_TMP=1`).
 */
export function trackTempDir(dir: string): string {
	// Reject a relative path up front: `rmSync(dir)` in teardown would otherwise delete a same-named directory under the
	// test process cwd, and the marker would be stamped there instead of in the temp dir the caller created.
	if (!isAbsolute(dir)) throw new Error(`trackTempDir requires an absolute path, got: ${dir}`);
	markManagedTempDir(dir);
	tempDirs.add(dir);
	return dir;
}

/**
 * Register a runtime: it is `stop()` + `stopAndWait()`ed once the test ends, so no rack process
 * is left behind even when the test fails halfway.
 */
export function trackRuntime(runtime: { stop(): void; stopAndWait(): Promise<void> }): void {
	runtimes.add(runtime);
}

/** Register a child process: kill its whole descendant tree on teardown, then finish off the child itself. */
export function trackChild(child: ChildProcess): ChildProcess {
	children.add(child);
	return child;
}

/**
 * A clean project dir (with the `.pi/steward/teams/<team>/` skeleton and an empty roster), cleaned
 * up automatically when the test ends.
 */
export function freshProject(tag: string): { dir: string; paths: StewardPaths; team: Team } {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
}

afterEach(async () => {
	const failures: string[] = [];
	for (const runtime of runtimes) {
		try {
			runtime.stop();
			await runtime.stopAndWait();
		} catch (error) {
			failures.push(`runtime teardown failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	runtimes.clear();
	for (const child of children) {
		if (child.pid !== undefined) {
			killDescendantTree(child.pid);
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGKILL");
				} catch {
					// kill reports ESRCH when the process already exited on its own; reclamation must not turn the whole run red for that.
				}
			}
		}
	}
	children.clear();
	if (process.env.PI_UNIT_KEEP_TMP === "1") return;
	for (const dir of tempDirs) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch (error) {
			failures.push(`temp dir cleanup failed ${dir}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	tempDirs.clear();
	if (failures.length > 0) throw new Error(failures.join("；"));
});
