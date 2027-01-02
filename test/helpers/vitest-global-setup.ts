/**
 * Vitest run-wide globalSetup:
 * - isolates every test run's temporary directories under `<tmpdir>/ordon-test-runs/run-<pid>-<rand>/`
 *   (instead of scattering thousands of entries directly into `/tmp/` root);
 * - sweeps dead-PID leftover `run-*` directories from earlier crashed/SIGKILLed test runs on startup;
 * - provisions a shared Git template cache (`ORDON_GIT_TEMPLATE_CACHE_DIR`) inside the run directory
 *   and deletes the entire run directory cleanly on teardown.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUNS_ROOT_NAME = "ordon-test-runs";
const RUN_DIR_RE = /^run-(\d+)-/;

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function sweepDeadRunDirs(runsRoot: string): void {
	try {
		for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const match = RUN_DIR_RE.exec(entry.name);
			if (!match) continue;
			const pid = Number.parseInt(match[1]!, 10);
			if (pid === process.pid || isPidAlive(pid)) continue;
			try {
				rmSync(join(runsRoot, entry.name), { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of stale test runs.
			}
		}
	} catch {
		// Ignore missing/unreadable root.
	}
}

export default function setup(): () => void {
	const runsRoot = join(tmpdir(), RUNS_ROOT_NAME);
	mkdirSync(runsRoot, { recursive: true });
	sweepDeadRunDirs(runsRoot);
	const runDir = mkdtempSync(join(runsRoot, `run-${process.pid}-`));
	const tplDir = join(runDir, "git-tpl");
	mkdirSync(tplDir, { recursive: true });
	process.env.ORDON_TEST_TMP_ROOT = runDir;
	process.env.ORDON_GIT_TEMPLATE_CACHE_DIR = tplDir;
	return () => {
		try {
			if (existsSync(runDir)) rmSync(runDir, { recursive: true, force: true });
		} catch {
			// Best-effort teardown cleanup.
		}
	};
}
