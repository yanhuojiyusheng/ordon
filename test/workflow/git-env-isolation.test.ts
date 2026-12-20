import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { rackSpawnEnv } from "../../src/rack/host.ts";
import { GIT_REDIRECT_ENV_KEYS, sanitizedGitEnv } from "../../src/project/git-env.ts";
import { computeIntegrationDrift, computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.ts";
import { buildRepoSkeleton } from "../../src/workflow/repo-map.ts";
import { repoRoot } from "../../src/workflow/worktree.ts";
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
		const base: NodeJS.ProcessEnv = { PATH: "/bin", KEEP: "1", GIT_EDITOR: "base" };
		for (const key of GIT_REDIRECT_ENV_KEYS) base[key] = `/tmp/${key}`;

		const env = sanitizedGitEnv(base, { GIT_EDITOR: "true", EXTRA: "2" });
		for (const key of GIT_REDIRECT_ENV_KEYS) expect(env[key], `${key} must be stripped`).toBeUndefined();
		expect(env.KEEP).toBe("1");
		expect(env.GIT_EDITOR).toBe("true");
		expect(env.EXTRA).toBe("2");
		expect(base.GIT_DIR, "the base object must not be mutated").toBe("/tmp/GIT_DIR");
		expect(sanitizedGitEnv({ GIT_DIR: "/old" }, { GIT_DIR: "/explicit" }).GIT_DIR).toBe("/explicit");
	});

	it("rackSpawnEnv strips inherited git redirect variables while keeping git editor guards", () => {
		const env = rackSpawnEnv(2, {
			PATH: "/bin",
			GIT_DIR: "/tmp/a/.git",
			GIT_WORK_TREE: "/tmp/a",
			GIT_INDEX_FILE: "/tmp/a/.git/index",
			PI_STEWARD_HOST_SDK: "/sdk",
		});
		expect(env.GIT_DIR).toBeUndefined();
		expect(env.GIT_WORK_TREE).toBeUndefined();
		expect(env.GIT_INDEX_FILE).toBeUndefined();
		expect(env.GIT_EDITOR).toBe("true");
		expect(env.GIT_SEQUENCE_EDITOR).toBe("true");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
	});

	it("git helpers stay on repo B when host env redirects GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE to repo A", () => {
		const root = trackTempDir(mkdtempSync(join(tmpdir(), "steward-git-env-")));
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
});
