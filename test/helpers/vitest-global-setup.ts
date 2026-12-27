/**
 * Vitest run-wide globalSetup: provisions a single shared temporary directory for cached Git template
 * repositories (`STEWARD_GIT_TEMPLATE_CACHE_DIR`) so every forked worker (both `fast` and `isolated`
 * projects) reuses identical 1-commit `.git` skeletons via `<1ms` filesystem copies instead of each
 * worker re-running `git init` / `git commit` subprocesses, and deletes the cache cleanly on teardown.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup(): () => void {
	const dir = mkdtempSync(join(tmpdir(), "steward-git-tpl-run-"));
	process.env.STEWARD_GIT_TEMPLATE_CACHE_DIR = dir;
	return () => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort teardown cleanup.
		}
	};
}
