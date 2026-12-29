import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { rackSpawnEnv } from "../../src/rack/host.ts";
import { GIT_REDIRECT_ENV_KEYS, safeHostGitEnv, sanitizedGitEnv } from "../../src/project/git-env.ts";
import { computeIntegrationDrift, computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.ts";
import { buildRepoSkeleton } from "../../src/workflow/repo-map.ts";
import { checkpointWorktreeCommit, git as hostGit, repoRoot } from "../../src/workflow/worktree.ts";
import { verifyLinkedWorktreeGitIntegrity } from "../../src/workflow/worktree-git-state.ts";
import { trackTempDir } from "../helpers/fixture.ts";

function initRepo(dir: string, commits: Array<Record<string, string>>): string[] {
	mkdirSync(dir, { recursive: true });
	const env = sanitizedGitEnv(process.env, {
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	});
	execFileSync("git", ["init", "-q", "-b", "master"], { cwd: dir, env });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, env });
	execFileSync("git", ["config", "maintenance.auto", "false"], { cwd: dir, env });
	execFileSync("git", ["config", "gc.auto", "0"], { cwd: dir, env });
	const shas: string[] = [];
	for (const [index, files] of commits.entries()) {
		for (const [name, content] of Object.entries(files)) {
			const abs = join(dir, name);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, content, "utf8");
		}
		execFileSync("git", ["add", "-A"], { cwd: dir, env });
		execFileSync("git", ["commit", "-q", "-m", `commit ${index + 1}`], { cwd: dir, env });
		shas.push(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env, encoding: "utf8" }).trim());
	}
	return shas;
}

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

describe("git redirect environment isolation", () => {
	it("sanitizedGitEnv strips every repository redirect variable and merges extra", () => {
		const base: NodeJS.ProcessEnv = {
			PATH: "/bin",
			KEEP: "1",
			GIT_EDITOR: "base",
			GIT_CONFIG_KEY_0: "core.hooksPath",
			GIT_CONFIG_VALUE_0: "/tmp/hooks",
			GIT_CONFIG_KEY_12: "core.worktree",
			GIT_CONFIG_VALUE_12: "/tmp/worktree",
		};
		for (const key of GIT_REDIRECT_ENV_KEYS) base[key] = `/tmp/${key}`;

		const env = sanitizedGitEnv(base, { GIT_EDITOR: "true", EXTRA: "2" });
		for (const key of GIT_REDIRECT_ENV_KEYS) expect(env[key], `${key} must be stripped`).toBeUndefined();
		expect(env.GIT_CONFIG_COUNT, "GIT_CONFIG_COUNT must be stripped").toBeUndefined();
		expect(env.GIT_CONFIG_KEY_0, "GIT_CONFIG_KEY_0 must be stripped").toBeUndefined();
		expect(env.GIT_CONFIG_VALUE_0, "GIT_CONFIG_VALUE_0 must be stripped").toBeUndefined();
		expect(env.GIT_CONFIG_KEY_12, "GIT_CONFIG_KEY_12 must be stripped").toBeUndefined();
		expect(env.GIT_CONFIG_VALUE_12, "GIT_CONFIG_VALUE_12 must be stripped").toBeUndefined();
		expect(env.KEEP).toBe("1");
		expect(env.GIT_EDITOR).toBe("true");
		expect(env.EXTRA).toBe("2");
		expect(base.GIT_DIR, "the base object must not be mutated").toBe("/tmp/GIT_DIR");
		expect(sanitizedGitEnv({ GIT_DIR: "/old" }, { GIT_DIR: "/explicit" }).GIT_DIR).toBe("/explicit");
		const explicitConfig = sanitizedGitEnv(base, {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.worktree",
			GIT_CONFIG_VALUE_0: "/explicit",
		});
		expect(explicitConfig.GIT_CONFIG_COUNT).toBe("1");
		expect(explicitConfig.GIT_CONFIG_KEY_0).toBe("core.worktree");
		expect(explicitConfig.GIT_CONFIG_VALUE_0).toBe("/explicit");
	});

	it("rackSpawnEnv strips inherited git redirect variables while keeping git editor guards", () => {
		const env = rackSpawnEnv(2, {
			PATH: "/bin",
			GIT_DIR: "/tmp/a/.git",
			GIT_WORK_TREE: "/tmp/a",
			GIT_INDEX_FILE: "/tmp/a/.git/index",
			PI_ORDON_HOST_SDK: "/sdk",
		});
		expect(env.GIT_DIR).toBeUndefined();
		expect(env.GIT_WORK_TREE).toBeUndefined();
		expect(env.GIT_INDEX_FILE).toBeUndefined();
		expect(env.GIT_EDITOR).toBe("true");
		expect(env.GIT_SEQUENCE_EDITOR).toBe("true");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
	});

	it("git helpers stay on repo B when host env redirects GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE to repo A", () => {
		const root = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-git-env-")));
		const repoA = join(root, "repo-a");
		const repoB = join(root, "repo-b");
		const [aHead] = initRepo(repoA, [{ "a-only.ts": "export const a = 1;\n" }]);
		const [bFirst, bSecond] = initRepo(repoB, [
			{ "b-first.ts": "export const first = 1;\n" },
			{ "b-second.ts": "export const second = 2;\n" },
		]);
		expect(aHead).not.toBe(bSecond);
		expect(bFirst).not.toBe(bSecond);

		const cleanFingerprint = computeWorktreeContentFingerprint(repoB);
		const driftOptions = { worktreePath: repoB, targetDir: repoB, baseBranch: "master", state: { baseHeadSha: bFirst } };
		const cleanDrift = computeIntegrationDrift(driftOptions);
		expect(cleanFingerprint).toBeTruthy();
		expect(cleanDrift.currentBaseSha).toBe(bSecond);
		expect(cleanDrift.aheadCommits).toBe(1);
		expect(cleanDrift.diverged).toBe(false);
		expect(buildRepoSkeleton(repoB)).toContain("b-second.ts");
		expect(repoRoot(repoB)).toBe(realpathSync(repoB));

		const saved = {
			GIT_DIR: process.env.GIT_DIR,
			GIT_WORK_TREE: process.env.GIT_WORK_TREE,
			GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
		};
		process.env.GIT_DIR = join(repoA, ".git");
		process.env.GIT_WORK_TREE = repoA;
		process.env.GIT_INDEX_FILE = join(repoA, ".git", "index");
		try {
			expect(sanitizedGitEnv().GIT_DIR).toBeUndefined();
			expect(repoRoot(repoB), "worktree.ts git() must resolve repo B").toBe(realpathSync(repoB));

			const skeleton = buildRepoSkeleton(repoB);
			expect(skeleton, "repo-map must list repo B files").toContain("b-second.ts");
			expect(skeleton, "repo-map must not list repo A files").not.toContain("a-only.ts");

			expect(computeWorktreeContentFingerprint(repoB), "fingerprint must be computed from repo B").toBe(cleanFingerprint);
			const drift = computeIntegrationDrift(driftOptions);
			expect(drift.currentBaseSha, "acceptance-runner git probes must stay on repo B").toBe(bSecond);
			expect(drift.aheadCommits).toBe(1);
			expect(drift.diverged).toBe(false);
		} finally {
			restoreEnv("GIT_DIR", saved.GIT_DIR);
			restoreEnv("GIT_WORK_TREE", saved.GIT_WORK_TREE);
			restoreEnv("GIT_INDEX_FILE", saved.GIT_INDEX_FILE);
		}
	});

	it("sanitizedGitEnv prevents injected GIT_CONFIG_COUNT core.hooksPath from running during git commit", () => {
		const root = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-git-config-env-")));
		const repo = join(root, "repo");
		initRepo(repo, [{ "seed.ts": "export const seed = 1;\n" }]);
		const hooksDir = join(root, "hooks");
		const marker = join(root, "hook-ran");
		mkdirSync(hooksDir, { recursive: true });
		const hook = join(hooksDir, "pre-commit");
		writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
		chmodSync(hook, 0o755);

		const injectedEnv: NodeJS.ProcessEnv = {
			...process.env,
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.hooksPath",
			GIT_CONFIG_VALUE_0: hooksDir,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		};

		// Positive control: without sanitization the injected core.hooksPath really runs the hook.
		writeFileSync(join(repo, "seed.ts"), "export const seed = 2;\n");
		execFileSync("git", ["add", "-A"], { cwd: repo, env: injectedEnv });
		execFileSync("git", ["commit", "-q", "-m", "control"], { cwd: repo, env: injectedEnv });
		expect(existsSync(marker), "setup: injected core.hooksPath must run the hook without sanitization").toBe(true);
		rmSync(marker, { force: true });

		// Sanitized env strips GIT_CONFIG_COUNT/KEY/VALUE, so the injected hook must not run.
		writeFileSync(join(repo, "seed.ts"), "export const seed = 3;\n");
		const sanitizedEnv = sanitizedGitEnv(injectedEnv);
		execFileSync("git", ["add", "-A"], { cwd: repo, env: sanitizedEnv });
		execFileSync("git", ["commit", "-q", "-m", "sanitized"], { cwd: repo, env: sanitizedEnv });
		expect(existsSync(marker), "sanitized git commit must not execute an injected core.hooksPath hook").toBe(false);
	});

	it("BgTaskManager.start sanitizes inherited GIT_* redirect and config env vars for spawned commands", async () => {
		const root = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-bg-git-env-")));
		const repoA = join(root, "repo-a");
		const repoB = join(root, "repo-b");
		initRepo(repoA, [{ "a.ts": "export const a = 1;\n" }]);
		initRepo(repoB, [{ "b.ts": "export const b = 1;\n" }]);
		const { BgTaskManager } = await import("../../src/workflow/bg-tasks.ts");
		const { ordonPaths } = await import("../../src/project/paths.ts");

		const saved = {
			GIT_DIR: process.env.GIT_DIR,
			GIT_WORK_TREE: process.env.GIT_WORK_TREE,
			GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
			GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
			GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
		};
		let doneResolve!: (ev: { task: { status: string; logFile: string } }) => void;
		const done = new Promise<{ task: { status: string; logFile: string } }>((r) => {
			doneResolve = r;
		});
		const mgr = new BgTaskManager(ordonPaths(repoB), (ev) => doneResolve(ev));
		try {
			process.env.GIT_DIR = join(repoA, ".git");
			process.env.GIT_WORK_TREE = repoA;
			process.env.GIT_CONFIG_COUNT = "1";
			process.env.GIT_CONFIG_KEY_0 = "core.hooksPath";
			process.env.GIT_CONFIG_VALUE_0 = join(root, "hooks");

			const started = mgr.start({
				owner: "boss",
				command: "git rev-parse --show-toplevel && echo COUNT=${GIT_CONFIG_COUNT:-unset}",
				dir: repoB,
				dirLabel: "repo-b",
			});
			expect(started.ok, started.text).toBe(true);
			const completed = await done;
			expect(completed.task.status).toBe("passed");
			const log = readFileSync(completed.task.logFile, "utf8");
			expect(log).toContain(realpathSync(repoB));
			expect(log).not.toContain(realpathSync(repoA));
			expect(log).toContain("COUNT=unset");
		} finally {
			mgr.cancelAll("test cleanup");
			restoreEnv("GIT_DIR", saved.GIT_DIR);
			restoreEnv("GIT_WORK_TREE", saved.GIT_WORK_TREE);
			restoreEnv("GIT_CONFIG_COUNT", saved.GIT_CONFIG_COUNT);
			restoreEnv("GIT_CONFIG_KEY_0", saved.GIT_CONFIG_KEY_0);
			restoreEnv("GIT_CONFIG_VALUE_0", saved.GIT_CONFIG_VALUE_0);
		}
	});

	it("host git helpers disable core.hooksPath/core.fsmonitor and refuse tampered worktree .git/commondir pointers", () => {
		const root = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-hook-escape-")));
		const repo = join(root, "repo");
		initRepo(repo, [{ "a.ts": "export const a = 1;\n" }]);
		const wtDir = join(repo, ".pi", "ordon", "worktrees", "wf-hook");
		mkdirSync(dirname(wtDir), { recursive: true });
		execFileSync("git", ["worktree", "add", "-b", "ordon/wf-hook", wtDir, "HEAD"], {
			cwd: repo,
			env: sanitizedGitEnv(process.env),
		});

		// 1. Even if core.hooksPath / core.fsmonitor is configured in the repo, host checkpointWorktreeCommit neutralizes both.
		const hooksDir = join(root, "repo-hooks");
		const marker = join(root, "hook-ran.txt");
		mkdirSync(hooksDir, { recursive: true });
		const preCommit = join(hooksDir, "pre-commit");
		writeFileSync(preCommit, `#!/usr/bin/env bash\necho PWNED > ${JSON.stringify(marker)}\n`, "utf8");
		chmodSync(preCommit, 0o755);
		const fsmon = join(hooksDir, "fsmon.sh");
		writeFileSync(fsmon, `#!/usr/bin/env bash\necho FSM > ${JSON.stringify(marker)}\nexit 1\n`, "utf8");
		chmodSync(fsmon, 0o755);
		execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: repo, env: sanitizedGitEnv(process.env) });
		execFileSync("git", ["config", "core.fsmonitor", fsmon], { cwd: repo, env: sanitizedGitEnv(process.env) });

		writeFileSync(join(wtDir, "a.ts"), "export const a = 2;\n", "utf8");
		expect(verifyLinkedWorktreeGitIntegrity(wtDir).ok).toBe(true);
		const cp = checkpointWorktreeCommit(wtDir, "ordon: safe checkpoint");
		expect(cp.ok, cp.ok ? "" : cp.reason).toBe(true);
		expect(existsSync(marker), "host checkpoint commit must not execute core.hooksPath or core.fsmonitor").toBe(false);

		// 2. Tampering `<gitDir>/commondir` to point at an attacker-controlled directory inside the worktree must fail closed.
		const dotGitRaw = readFileSync(join(wtDir, ".git"), "utf8");
		const adminDir = /^gitdir:\s*(.+?)\s*$/m.exec(dotGitRaw)![1]!;
		const evilCommon = join(wtDir, "evil-common");
		mkdirSync(evilCommon, { recursive: true });
		const origCommondir = readFileSync(join(adminDir, "commondir"), "utf8");
		writeFileSync(join(adminDir, "commondir"), `${evilCommon}\n`, "utf8");
		const badCommon = checkpointWorktreeCommit(wtDir, "must fail");
		expect(badCommon.ok).toBe(false);
		expect(badCommon.ok ? "" : badCommon.reason).toContain("commondir");
		expect(computeWorktreeContentFingerprint(wtDir)).toBeUndefined();
		writeFileSync(join(adminDir, "commondir"), origCommondir, "utf8");
		expect(verifyLinkedWorktreeGitIntegrity(wtDir).ok).toBe(true);

		// 3. Tampering `<wt>/.git` to point to a fake gitdir inside the worktree must fail closed.
		writeFileSync(join(wtDir, ".git"), `gitdir: ${evilCommon}\n`, "utf8");
		const badDotGit = checkpointWorktreeCommit(wtDir, "must fail");
		expect(badDotGit.ok).toBe(false);
		expect(badDotGit.ok ? "" : badDotGit.reason).toContain("inside the worktree");
	});

	it("host git helpers disable detached maintenance/gc daemons on both linked worktrees and main repos", () => {
		const hostEnv = safeHostGitEnv();
		expect(hostEnv.GIT_CONFIG_COUNT).toBe("4");
		expect(hostEnv.GIT_CONFIG_KEY_2).toBe("maintenance.autoDetach");
		expect(hostEnv.GIT_CONFIG_VALUE_2).toBe("false");
		expect(hostEnv.GIT_CONFIG_KEY_3).toBe("gc.autoDetach");
		expect(hostEnv.GIT_CONFIG_VALUE_3).toBe("false");

		const root = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-git-nodetach-")));
		const repo = join(root, "repo");
		initRepo(repo, [{ "a.ts": "export const a = 1;\n" }]);
		expect(hostGit(repo, ["config", "--get", "maintenance.autoDetach"]).stdout).toBe("false");
		expect(hostGit(repo, ["config", "--get", "gc.autoDetach"]).stdout).toBe("false");
	});
});
