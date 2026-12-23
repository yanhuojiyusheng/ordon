import { existsSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));
const srcDir = resolve(root, "src");
const verbose = process.env.PI_UNIT_VERBOSE === "1";

/**
 * Test files that require strict file-level module isolation (`isolate: true`):
 * - any file using `vi.mock(...)` or `process.chdir(...)` (enforced by `test/scripts/vitest-config-budget.test.ts`),
 * - heavy multi-process / global-mode-lifecycle integration suites,
 * - any future test explicitly named `*.isolated.test.ts`.
 *
 * Every other test file runs in the `fast` project (`pool: "forks"`, `isolate: false`) so each fork worker loads
 * the `src/` and Pi dependency graph once per worker instead of hundreds of times per suite run.
 */
export const ISOLATED_TEST_PATTERNS: readonly string[] = [
	"test/**/*.isolated.test.ts",
	"test/helpers/process-tree.test.ts",
	"test/extension/mode-lifecycle*.test.ts",
	"test/extension/init-template.test.ts",
	"test/project/atomic-file-owner-toctou.test.ts",
	"test/project/project-state-a.test.ts",
	"test/project/project-state-b.test.ts",
	"test/project/tmp-cleanup-lstat-failure.test.ts",
	"test/team/approval-unreadable-write.test.ts",
	"test/team/lifecycle-status.test.ts",
	"test/team/roster-hire-recall.test.ts",
	"test/workflow/cancel-releases-temp-participants.test.ts",
	"test/workflow/integration-sandbox-wrap.test.ts",
	"test/workflow/lock-order-task-history.test.ts",
	"test/workflow/task-model-tree.test.ts",
	"test/workflow/workflow-terminal-archive-atomicity.test.ts",
	"test/workflow/worktree-scratch-lock-release.test.ts",
];

/**
 * Compute an adaptive Vitest fork pool cap from host CPU cores and total RAM:
 * - explicit `PI_UNIT_WORKERS` always wins;
 * - standalone runs scale with machine CPU & RAM (~0.75 GB per fork worker) while leaving headroom;
 * - disposable integration verification snapshots (`worktrees/snap-*`) are single-owner verification checkouts
 *   rather than N concurrent member workers, so they receive 75% of the standalone budget (clamped to `[1, standalone]`);
 * - other isolated checkouts under `.pi/steward/` (member task worktrees, pipeline `wf-*` worktrees, department
 *   main-branch worktrees) quarter the budget so multiple parallel worktrees running `pnpm check` simultaneously do
 *   not saturate host CPU/IO.
 */
export function resolveAdaptiveMaxWorkers(
	options: { checkoutRoot?: string; envWorkers?: string; cpus?: number; memBytes?: number } = {},
): number {
	const raw = (options.envWorkers ?? process.env.PI_UNIT_WORKERS)?.trim();
	if (raw && /^\d+$/.test(raw)) {
		const parsed = Number.parseInt(raw, 10);
		if (parsed >= 1) return parsed;
	}
	const cpus = Math.max(1, options.cpus ?? availableParallelism());
	const memBytes = options.memBytes ?? totalmem();
	const memWorkers = Math.max(1, Math.floor(memBytes / (768 * 1024 * 1024)));
	const standaloneBudget = Math.max(1, Math.min(12, Math.max(2, Math.floor(cpus * 0.75)), memWorkers));
	const checkoutRoot = options.checkoutRoot ?? root;
	if (isSnapshotWorktreeCheckout(checkoutRoot)) {
		return Math.min(standaloneBudget, Math.max(2, Math.floor(standaloneBudget * 0.75)));
	}
	if (isIsolatedWorktreeCheckout(checkoutRoot)) {
		// Quarter the standalone budget and floor at 1. Never fall back to 2 when the quarter floors to 0:
		// on a low-budget host (standaloneBudget 1–3) that made an isolated run take 2 workers and even
		// exceed standalone (2 > 1), so parallel worktrees oversubscribed instead of scaling down.
		return Math.max(1, Math.min(4, Math.floor(standaloneBudget / 4)));
	}
	return standaloneBudget;
}

/**
 * Whether `checkoutRoot` is a disposable combined integration verification snapshot (`worktrees/snap-*`).
 */
export function isSnapshotWorktreeCheckout(checkoutRoot: string): boolean {
	const normalizedRoot = checkoutRoot.replace(/\\/g, "/");
	return /\/\.(?:pi\/)?steward\/(?:teams\/[^/]+\/)?(?:members\/[^/]+\/)?worktrees\/snap-[^/]+(?:\/|$)/.test(
		normalizedRoot,
	);
}

/**
 * Whether `checkoutRoot` is an isolated checkout under the project's `.pi/steward/` state: a member task worktree
 * (`members/<dir>/worktrees/<taskId>`), a department main-branch worktree (`departments/<deptId>/worktree`, which has
 * no trailing separator), or the legacy state-root `worktrees/<taskId>`; each may sit under `teams/<team>/`.
 */
export function isIsolatedWorktreeCheckout(checkoutRoot: string): boolean {
	const normalizedRoot = checkoutRoot.replace(/\\/g, "/");
	return /\/\.(?:pi\/)?steward\/(?:teams\/[^/]+\/)?(?:(?:members\/[^/]+\/)?worktrees\/[^/]+|departments\/[^/]+\/worktree(?:\/|$))/.test(
		normalizedRoot,
	);
}

const maxWorkers = resolveAdaptiveMaxWorkers();

/**
 * Inside `src/`, NodeNext requires relative `.js` suffixes (while the `rack.ts` direct-run chain uses `.ts`);
 * Vite does not automatically fall back from `./foo.js` to `./foo.ts`, so resolve that fallback only within `src/`.
 */
const srcTsSuffixFallback = (): Plugin => ({
	name: "pi-steward/src-ts-suffix-fallback",
	enforce: "pre",
	resolveId(source, importer) {
		const relative = source.startsWith("./") || source.startsWith("../");
		if (!importer || !relative || !source.endsWith(".js")) return null;
		const from = importer.split("?")[0];
		if (!from) return null;
		const target = resolve(dirname(from), source);
		if (!target.startsWith(`${srcDir}${sep}`)) return null;
		const ts = `${target.slice(0, -".js".length)}.ts`;
		return existsSync(ts) ? ts : null;
	},
});

export default defineConfig({
	plugins: [srcTsSuffixFallback()],
	test: {
		globals: false,
		environment: "node",
		setupFiles: ["test/helpers/setup.ts"],
		// forks: SQLite file locks, process.chdir, spawn, and signal races are most stable in isolated worker processes.
		pool: "forks",
		maxWorkers,
		testTimeout: 60_000,
		hookTimeout: 15_000,
		teardownTimeout: 10_000,
		env: {
			PI_OFFLINE: "1",
			PI_STEWARD_GLOBAL_CONFIG: "",
			PI_STEWARD_CRASH_LOG: "none",
			PI_STEWARD_DISABLE_TMP_CLEANUP: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
			GIT_CONFIG_NOSYSTEM: "1",
		},
		unstubEnvs: true,
		restoreMocks: true,
		// PI_UNIT_VERBOSE=1: `pnpm check:verbose` uses the same flag for both unit tests and check:docs.
		reporters: [verbose ? "verbose" : "dot", ...(process.env.GITHUB_ACTIONS ? ["github-actions"] : [])],
		silent: verbose ? false : "passed-only",
		projects: [
			{
				extends: true,
				test: {
					name: "fast",
					include: ["test/**/*.test.ts"],
					exclude: [...ISOLATED_TEST_PATTERNS],
					isolate: false,
				},
			},
			{
				extends: true,
				test: {
					name: "isolated",
					include: [...ISOLATED_TEST_PATTERNS],
					isolate: true,
				},
			},
		],
	},
});
