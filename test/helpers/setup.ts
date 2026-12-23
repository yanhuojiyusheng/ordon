import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, vi } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function applyHostIsolationEnv(): void {
	process.env.PI_STEWARD_GLOBAL_CONFIG = "";
	process.env.PI_STEWARD_CRASH_LOG = "none";
	process.env.PI_STEWARD_DISABLE_TMP_CLEANUP = "1";
	delete process.env.PI_STEWARD_IN_RACK;

	const existingCeiling = (process.env.GIT_CEILING_DIRECTORIES ?? "")
		.split(delimiter)
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (!existingCeiling.includes(repoRoot)) {
		process.env.GIT_CEILING_DIRECTORIES = [...existingCeiling, repoRoot].join(delimiter);
	}
}

/**
 * Global setupFile: host isolation runs before any case and is restored after each test so `isolate: false`
 * workers never leak fake timers or `PI_STEWARD_*` env overrides across files.
 *
 * By default unit tests must not read the user's real `~/.pi/steward/config.json`, must not write the global crash log, must not
 * inherit the Rack recursion-guard variables (running tests inside a member session makes the extension entry exit silently and
 * produces false reds), and must not run the background temp-dir sweep. It also adds this repo root to `GIT_CEILING_DIRECTORIES`
 * so a non-git temp fixture cannot inherit the host's `.git` when `TMPDIR` is set inside the repo, leaking test branches/worktrees
 * into the main repo. Cases that need to verify those behaviours must override the env explicitly instead of relying on host defaults.
 */
applyHostIsolationEnv();

// Standalone child probes (e.g. `rack-routing-protocol.isolated.test.ts`) import this file directly outside Vitest to verify env cleanup.
if ("__vitest_worker__" in globalThis) {
	afterEach(() => {
		vi.useRealTimers();
		applyHostIsolationEnv();
	});
}
