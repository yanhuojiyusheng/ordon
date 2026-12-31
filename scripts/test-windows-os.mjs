#!/usr/bin/env node
/**
 * Targeted Windows portability & core runtime test runner for CI (`windows-os` job).
 *
 * Exercises the Windows-critical surface without POSIX-only assumptions (`mkfifo`, `chmod`, `SIGSTOP`,
 * `/bin/sh`, or privileged file symlinks): win32 path containment, SQLite/file locks, crash log,
 * process-tree inspection, Rack subprocess IPC & lifecycle, Git worktree locks/cleanup, repo-map,
 * M13 redaction, delivery/follow-ups, workflow graph engine, get_wf Host/Rack parity, usage metrics,
 * TUI snapshots/cost/settings persistence, and CI workflow contracts.
 *
 * Supports optional `--shard=<i>/<n>` forwarding to Vitest and fails closed if any listed file is missing.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WINDOWS_OS_TEST_FILES = [
	"test/helpers/process-tree.isolated.test.ts",
	"test/project/lock-notpromise-union.test.ts",
	"test/project/crash-log.test.ts",
	"test/rack/member-cwd-relative.test.ts",
	"test/rack/rack-subprocess.test.ts",
	"test/rack/rack-lifecycle-shutdown.test.ts",
	"test/rack/rack-protocol-edge-cases.test.ts",
	"test/rack/rack-history-and-tasks.test.ts",
	"test/workflow/path-containment.test.ts",
	"test/workflow/worktree-locks-and-cleanup.test.ts",
	"test/workflow/repo-map-throttle.test.ts",
	"test/workflow/report-redaction.test.ts",
	"test/workflow/stale-notification-eviction.test.ts",
	"test/workflow/get-wf-readonly-data-plane.test.ts",
	"test/workflow/host-rack-parity.test.ts",
	"test/workflow/graph-engine.test.ts",
	"test/workflow/workflow-graph-model.test.ts",
	"test/workflow/cancelled-task-metrics.test.ts",
	"test/workflow/notification-lifecycle-consistency.test.ts",
	"test/workflow/follow-up-tracking.test.ts",
	"test/tui/cost-view.test.ts",
	"test/tui/settings.test.ts",
	"test/tui/wf-snapshot.test.ts",
	"test/tui/view-persistence.test.ts",
	"test/scripts/ci-workflows.test.ts",
];

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
	const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
	if (WINDOWS_OS_TEST_FILES.length === 0) {
		console.error("test-windows-os: FAIL: WINDOWS_OS_TEST_FILES must not be empty");
		process.exit(1);
	}
	const missing = WINDOWS_OS_TEST_FILES.filter((rel) => !existsSync(resolve(rootDir, rel)));
	if (missing.length > 0) {
		console.error(`test-windows-os: FAIL: missing listed OS test file(s): ${missing.join(", ")}`);
		process.exit(1);
	}
	const extraArgs = process.argv.slice(2).filter((arg) => arg !== "--");
	const vitestEntry = resolve(rootDir, "node_modules", "vitest", "vitest.mjs");
	const res = spawnSync(
		process.execPath,
		[vitestEntry, "run", "--configLoader", "native", ...extraArgs, ...WINDOWS_OS_TEST_FILES],
		{
			cwd: rootDir,
			stdio: "inherit",
			env: process.env,
		},
	);
	if (res.error) {
		console.error(`test-windows-os: failed to launch vitest: ${res.error.message}`);
		process.exit(1);
	}
	process.exit(res.status ?? 1);
}
