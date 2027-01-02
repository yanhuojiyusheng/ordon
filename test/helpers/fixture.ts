/**
 * Test fixtures and resource reclamation.
 *
 * The era of every test cleaning up after itself with `try/finally` is over: temp dirs, started
 * runtimes and spawned child processes are all registered here, and `afterEach` finishes the job
 * uniformly (stop runtimes, then kill the child process trees, finally delete the temp dirs);
 * anything missed is still caught by the reaper. Temp dirs are also stamped with this project's
 * ownership marker so leftovers from a killed process can be recognised by the background sweeper.
 */

import { type ChildProcess, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { afterEach } from "vitest";
import { ordonPaths, type OrdonPaths } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { markManagedTempDir } from "../../src/project/tmp-cleanup.ts";
import { captureProcessIdentity, killDescendantTree, type ProcessIdentity } from "./process-tree.ts";

const tempDirs = new Set<string>();
const runtimes = new Set<{ stop(): void; stopAndWait(): Promise<void> }>();
const children = new Set<ChildProcess>();
/** OS identity captured at registration, while the pid is guaranteed to still belong to the child (`null` = could not capture). */
const childIdentities = new WeakMap<ChildProcess, ProcessIdentity | null>();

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

/**
 * Register a child process: kill its whole descendant tree on teardown, then finish off the child itself.
 * The child's OS identity is snapshotted here (see `ProcessIdentity`), so teardown can recognise a recycled pid.
 * `identity` / `null` are test seams for simulating a recycled pid and an identity that could not be captured.
 */
export function trackChild(child: ChildProcess, identity?: ProcessIdentity | null): ChildProcess {
	children.add(child);
	// Capture only while the child is unreaped: an already exited child's pid may already be recycled, so a late
	// registration must record "unknown identity" rather than snapshot an unrelated process.
	const alive = child.exitCode === null && child.signalCode === null;
	const captured =
		identity !== undefined ? identity : alive && child.pid !== undefined ? (captureProcessIdentity(child.pid) ?? null) : null;
	childIdentities.set(child, captured);
	return child;
}

/** Wait (bounded) for a spawned ChildProcess to be reaped by Node so isolated workers do not reparent dying children to PID 1. */
export function waitChildExit(child: ChildProcess, timeoutMs = 1_500): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	if (typeof child.once !== "function") return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			child.removeListener("exit", done);
			child.removeListener("error", done);
			resolve();
		};
		const timer = setTimeout(done, timeoutMs);
		timer.unref();
		child.once("exit", done);
		child.once("error", done);
	});
}

/**
 * Reap every registered child: kill its descendant tree, then the child itself (only while it is still unreaped).
 * Extracted from `afterEach` so the reclamation path itself can be unit-tested. Returns any live children that
 * were sent `SIGKILL` so async callers (`cleanupTracked`) can await their exit before the worker exits.
 *
 * A child that already exited but whose identity could not be captured is skipped: its pid may have been recycled by
 * an unrelated process, and enumerating that pid's tree would kill innocent descendants. Nothing is lost: once the
 * child died its own descendants were reparented to init, so they are not reachable through that pid anyway.
 */
export function reapTrackedChildren(): ChildProcess[] {
	const signalled: ChildProcess[] = [];
	for (const child of children) {
		if (child.pid === undefined) continue;
		const exited = child.exitCode !== null || child.signalCode !== null;
		const identity = childIdentities.get(child) ?? null;
		// An unreaped child's pid cannot have been recycled yet, so the plain tree walk is still safe there.
		if (!exited || identity !== null) killDescendantTree(child.pid, { identity: identity ?? undefined });
		if (!exited) {
			try {
				child.kill("SIGKILL");
				signalled.push(child);
			} catch {
				// kill reports ESRCH when the process already exited on its own; reclamation must not turn the whole run red for that.
			}
		}
	}
	children.clear();
	return signalled;
}

const templateRepos = new Map<string, string>();
let templateCleanupRegistered = false;

export interface TemplateRepoOptions {
	branch?: string;
	/** Initial committed files (pass `{}` with `allowEmpty: true` for an empty initial commit). */
	files?: Record<string, string>;
	allowEmpty?: boolean;
	userEmail?: string;
	userName?: string;
	commitMessage?: string;
}

/** Base temp directory for test fixtures: isolates under `ORDON_TEST_TMP_ROOT` when Vitest globalSetup provisioned one. */
export function testTmpRoot(): string {
	const envRoot = process.env.ORDON_TEST_TMP_ROOT?.trim();
	if (envRoot && existsSync(envRoot)) return envRoot;
	return tmpdir();
}

function ensureTemplateRepo(options: TemplateRepoOptions = {}): string {
	const branch = options.branch ?? "main";
	const allowEmpty = Boolean(options.allowEmpty);
	const files = options.files ?? (allowEmpty ? {} : { "README.md": "hello\n" });
	const userEmail = options.userEmail ?? "t@example.com";
	const userName = options.userName ?? "t";
	const commitMessage = options.commitMessage ?? "init";
	const key = JSON.stringify({ branch, files, allowEmpty, userEmail, userName, commitMessage });
	const cached = templateRepos.get(key);
	if (cached && existsSync(cached)) return cached;

	const sharedRoot = process.env.ORDON_GIT_TEMPLATE_CACHE_DIR?.trim();
	const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
	const sharedDir = sharedRoot && existsSync(sharedRoot) ? join(sharedRoot, hash) : undefined;
	if (sharedDir && existsSync(sharedDir)) {
		templateRepos.set(key, sharedDir);
		return sharedDir;
	}

	const stagingDir = sharedDir
		? mkdtempSync(join(sharedRoot!, `.tmp-${hash}-${process.pid}-`))
		: mkdtempSync(join(testTmpRoot(), `ordon-git-tpl-${process.pid}-`));
	for (const [relPath, content] of Object.entries(files)) {
		const abs = join(stagingDir, relPath);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, content, "utf8");
	}
	const gitEnv: NodeJS.ProcessEnv = {
		...process.env,
		GIT_AUTHOR_NAME: userName,
		GIT_AUTHOR_EMAIL: userEmail,
		GIT_COMMITTER_NAME: userName,
		GIT_COMMITTER_EMAIL: userEmail,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const runGit = (args: string[]) => {
		execFileSync("git", args, { cwd: stagingDir, env: gitEnv, stdio: ["ignore", "pipe", "pipe"] });
	};
	runGit(["init", "-q", "-b", branch]);
	// Write local git config directly instead of spawning 3 synchronous `git config` subprocesses.
	const esc = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	appendFileSync(
		join(stagingDir, ".git", "config"),
		`\n[user]\n\temail = "${esc(userEmail)}"\n\tname = "${esc(userName)}"\n[commit]\n\tgpgsign = false\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n`,
		"utf8",
	);
	// Keep `trackTempDir`'s `.ordon-tmp-owner.json` marker invisible to git status without polluting `.gitignore` or commit history.
	const excludeFile = join(stagingDir, ".git", "info", "exclude");
	mkdirSync(dirname(excludeFile), { recursive: true });
	writeFileSync(excludeFile, ".ordon-tmp-owner.json\n", { encoding: "utf8", flag: "a" });
	if (Object.keys(files).length > 0) runGit(["add", "-A"]);
	runGit(["commit", "-q", ...(allowEmpty ? ["--allow-empty"] : []), "-m", commitMessage]);

	if (sharedDir) {
		try {
			renameSync(stagingDir, sharedDir);
		} catch {
			// Another concurrent Vitest worker published the exact same immutable template first.
			rmSync(stagingDir, { recursive: true, force: true });
		}
		if (existsSync(sharedDir)) {
			templateRepos.set(key, sharedDir);
			return sharedDir;
		}
	}

	templateRepos.set(key, stagingDir);
	if (!templateCleanupRegistered) {
		templateCleanupRegistered = true;
		process.once("exit", () => {
			for (const tplDir of templateRepos.values()) {
				if (sharedRoot && tplDir.startsWith(sharedRoot)) continue;
				try {
					rmSync(tplDir, { recursive: true, force: true });
				} catch {
					// Best-effort process exit cleanup.
				}
			}
			templateRepos.clear();
		});
	}
	return stagingDir;
}

/**
 * Copy a per-worker cached 1-commit template git repository into `destDir` (`< 1ms` vs ~50ms for 6 synchronous `git`
 * child processes). Caller owns `destDir` cleanup (or use `freshTemplateRepo` for automatic `trackTempDir` cleanup).
 */
export function copyTemplateRepoInto(destDir: string, options: TemplateRepoOptions = {}): string {
	const tpl = ensureTemplateRepo(options);
	mkdirSync(destDir, { recursive: true });
	cpSync(tpl, destDir, { recursive: true });
	return destDir;
}

/**
 * Create a clean 1-commit git repository by copying a per-worker cached template directory (`< 1ms` vs ~50ms for
 * 6 synchronous `git` child processes). Cleaned up automatically by `afterEach` via `trackTempDir`.
 */
export function freshTemplateRepo(tag: string, options: TemplateRepoOptions = {}): string {
	const dir = realpathSync.native(mkdtempSync(join(testTmpRoot(), `ordon-${tag}-`)));
	copyTemplateRepoInto(dir, options);
	return trackTempDir(dir);
}

/**
 * A clean project dir (with the `.pi/ordon/teams/<team>/` skeleton and an empty roster), cleaned
 * up automatically when the test ends.
 */
export function freshProject(tag: string): { dir: string; paths: OrdonPaths; team: Team } {
	const dir = trackTempDir(realpathSync.native(mkdtempSync(join(testTmpRoot(), `ordon-${tag}-`))));
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
}

/**
 * Finish the registered resources: stop every runtime, reap children, then delete temp dirs unless `keepTempDirs`.
 * Extracted from `afterEach` so the reclamation path itself can be unit-tested. `keepTempDirs` (driven by
 * `PI_UNIT_KEEP_TMP=1`) only preserves the directories on disk: registries are still cleared and teardown failures
 * (including runtime stop errors) are still reported, so a failing run cannot silently pass or leak stale entries.
 */
export async function cleanupTracked(options: { keepTempDirs?: boolean } = {}): Promise<void> {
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
	const signalled = reapTrackedChildren();
	if (signalled.length > 0) {
		await Promise.all(signalled.map((child) => waitChildExit(child, 500)));
	}
	if (!options.keepTempDirs) {
		for (const dir of tempDirs) {
			try {
				rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
			} catch (error) {
				failures.push(`temp dir cleanup failed ${dir}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	tempDirs.clear();
	if (failures.length > 0) throw new Error(failures.join("；"));
}

afterEach(async () => {
	await cleanupTracked({ keepTempDirs: process.env.PI_UNIT_KEEP_TMP === "1" });
});
