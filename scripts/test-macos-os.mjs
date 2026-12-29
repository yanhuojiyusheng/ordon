#!/usr/bin/env node
/**
 * Targeted macOS/POSIX portability test runner for CI (`macos-os` job).
 *
 * Linux CI runs the entire 480+ file suite across Node 22 & 24. On scarce macOS runners, repeating
 * hundreds of platform-agnostic tests wastes runner minutes and queue capacity; instead, this runner
 * executes the OS-sensitive portability surface (symlinked `/var -> /private/var` canonicalization,
 * `ps`-based process-tree enumeration without `/proc`, POSIX process groups & signals, SQLite locks,
 * git worktrees, readonly fallback without `bwrap`, rack subprocesses, and atomic/timeline persistence).
 *
 * Fails closed if any listed file is missing or Vitest selects zero tests.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MACOS_OS_TEST_FILES = [
	"test/helpers/fixture.test.ts",
	"test/helpers/process-tree.isolated.test.ts",
	"test/project/lock-notpromise-union.test.ts",
	"test/project/atomic-file-owner-toctou.isolated.test.ts",
	"test/project/tmp-cleanup.test.ts",
	"test/project/session-path-containment.test.ts",
	"test/project/project-state-a.isolated.test.ts",
	"test/project/project-state-b.isolated.test.ts",
	"test/project/crash-log.test.ts",
	"test/rack/rack-subprocess.test.ts",
	"test/rack/rack-lifecycle-shutdown.test.ts",
	"test/rack/rack-routing-workdir.isolated.test.ts",
	"test/rack/rack-routing-lifecycle.isolated.test.ts",
	"test/rack/member-cwd-relative.test.ts",
	"test/rack/worktree-guard-git-alias.test.ts",
	"test/rack/worktree-guard-paths.test.ts",
	"test/rack/worktree-fs-sandbox.test.ts",
	"test/rack/session-file-escape.test.ts",
	"test/workflow/worktree-symlink-canonical.test.ts",
	"test/workflow/worktree-create-isolate-merge.test.ts",
	"test/workflow/worktree-locks-and-cleanup.test.ts",
	"test/workflow/worktree-claim-seize.test.ts",
	"test/workflow/worktree-manager-locks.test.ts",
	"test/workflow/worktree-member-dir-escape.test.ts",
	"test/workflow/bg-tasks.test.ts",
	"test/workflow/bg-task-sigkill-escalation.test.ts",
	"test/workflow/acceptance-runner-timeout.test.ts",
	"test/workflow/acceptance-fingerprint-symlink.test.ts",
	"test/workflow/acceptance-integration-dangling-symlink.test.ts",
	"test/workflow/git-env-isolation.test.ts",
	"test/workflow/readonly-sandbox-vitest.test.ts",
	"test/workflow/plan-gate.test.ts",
	"test/extension/reload-and-input.test.ts",
	"test/tui/view-persistence.test.ts",
];

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
	const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
	if (MACOS_OS_TEST_FILES.length === 0) {
		console.error("test-macos-os: FAIL: MACOS_OS_TEST_FILES must not be empty");
		process.exit(1);
	}
	const missing = MACOS_OS_TEST_FILES.filter((rel) => !existsSync(resolve(rootDir, rel)));
	if (missing.length > 0) {
		console.error(`test-macos-os: FAIL: missing listed OS test file(s): ${missing.join(", ")}`);
		process.exit(1);
	}
	const vitestBin = resolve(rootDir, "node_modules", ".bin", process.platform === "win32" ? "vitest.cmd" : "vitest");
	const res = spawnSync(vitestBin, ["run", "--configLoader", "native", ...MACOS_OS_TEST_FILES], {
		cwd: rootDir,
		stdio: "inherit",
		env: process.env,
	});
	if (res.error) {
		console.error(`test-macos-os: failed to launch vitest: ${res.error.message}`);
		process.exit(1);
	}
	process.exit(res.status ?? 1);
}
