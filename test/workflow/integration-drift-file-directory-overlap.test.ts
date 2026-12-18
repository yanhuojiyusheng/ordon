import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { computeIntegrationDrift } from "../../src/workflow/acceptance-runner.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test User");
	gitIn(dir, "config", "user.email", "test@example.com");
	writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function addWorktree(dir: string, name: string, baseSha: string): string {
	const wtDir = join(dir, ".pi", "steward", "worktrees", name);
	gitIn(dir, "worktree", "add", "-b", `steward/${name}`, wtDir, baseSha);
	return wtDir;
}

function commitFile(dir: string, relPath: string, content: string): void {
	const parts = relPath.split("/");
	if (parts.length > 1) {
		mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
	}
	writeFileSync(join(dir, ...parts), content, "utf8");
	gitIn(dir, "add", relPath);
	gitIn(dir, "commit", "-m", `add ${relPath}`);
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function createTestRuntime(
	dir: string,
	sessionId: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>,
) {
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(
		rt.team,
		rt.paths,
		members.map((m) => ({ ...m, department: "" })),
	);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();
	return { rt, bossMessages, gates, boundDirs };
}

it("detects a base file colliding with a task touched descendant path", () => {
	const dir = freshGitRepo("steward-drift-fd-forward");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = addWorktree(dir, "wt-fd-forward", baseC0);
	mkdirSync(join(wtDir, "docs"), { recursive: true });
	writeFileSync(join(wtDir, "docs", "probe.txt"), "worker probe\n", "utf8");
	commitFile(dir, "docs", "base file\n");

	const report = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: { baseHeadSha: baseC0, baseBranch: "master" },
		taskFiles: ["docs/probe.txt"],
	});
	expect(report.aheadCommits).toBe(1);
	expect(report.overlappingFiles).toEqual(["docs"]);
});

it("detects a task touched file colliding with a base path descendant", () => {
	const dir = freshGitRepo("steward-drift-fd-reverse");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = addWorktree(dir, "wt-fd-reverse", baseC0);
	writeFileSync(join(wtDir, "docs"), "worker file\n", "utf8");
	commitFile(dir, "docs/probe.txt", "base probe\n");

	const report = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: { baseHeadSha: baseC0, baseBranch: "master" },
		taskFiles: ["docs"],
	});
	expect(report.aheadCommits).toBe(1);
	expect(report.overlappingFiles).toEqual(["docs/probe.txt"]);
});

it("does not misreport unrelated sibling prefixes such as docs2", () => {
	const dirA = freshGitRepo("steward-drift-fd-prefix-a");
	const baseA = gitIn(dirA, "rev-parse", "HEAD");
	const wtA = addWorktree(dirA, "wt-fd-prefix-a", baseA);
	mkdirSync(join(wtA, "docs2"), { recursive: true });
	writeFileSync(join(wtA, "docs2", "probe.txt"), "worker probe\n", "utf8");
	commitFile(dirA, "docs", "base file\n");

	const reportA = computeIntegrationDrift({
		worktreePath: wtA,
		targetDir: dirA,
		state: { baseHeadSha: baseA, baseBranch: "master" },
		taskFiles: ["docs2/probe.txt"],
		writeScope: ["docs2/**"],
	});
	expect(reportA.aheadCommits).toBe(1);
	expect(reportA.overlappingFiles).toEqual([]);
	expect(reportA.relatedModuleFiles).toEqual([]);

	const dirB = freshGitRepo("steward-drift-fd-prefix-b");
	const baseB = gitIn(dirB, "rev-parse", "HEAD");
	const wtB = addWorktree(dirB, "wt-fd-prefix-b", baseB);
	writeFileSync(join(wtB, "docs"), "worker file\n", "utf8");
	commitFile(dirB, "docs2/probe.txt", "base probe\n");

	const reportB = computeIntegrationDrift({
		worktreePath: wtB,
		targetDir: dirB,
		state: { baseHeadSha: baseB, baseBranch: "master" },
		taskFiles: ["docs"],
	});
	expect(reportB.aheadCommits).toBe(1);
	expect(reportB.overlappingFiles).toEqual([]);
	expect(reportB.relatedModuleFiles).toEqual([]);
});

it("detects writeScope path and glob literal collisions in both directions", () => {
	const dir = freshGitRepo("steward-drift-fd-scope-forward");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = addWorktree(dir, "wt-fd-scope-forward", baseC0);
	commitFile(dir, "docs", "base file\n");

	for (const writeScope of [["docs/**"], ["docs/*.txt"], ["docs/probe.txt"], [{ file: "docs/probe.txt" }]]) {
		const report = computeIntegrationDrift({
			worktreePath: wtDir,
			targetDir: dir,
			state: { baseHeadSha: baseC0, baseBranch: "master" },
			writeScope,
		});
		expect(report.overlappingFiles, JSON.stringify(writeScope)).toEqual(["docs"]);
	}

	const dirReverse = freshGitRepo("steward-drift-fd-scope-reverse");
	const baseReverse = gitIn(dirReverse, "rev-parse", "HEAD");
	const wtReverse = addWorktree(dirReverse, "wt-fd-scope-reverse", baseReverse);
	commitFile(dirReverse, "docs/probe.txt", "base probe\n");
	const reverse = computeIntegrationDrift({
		worktreePath: wtReverse,
		targetDir: dirReverse,
		state: { baseHeadSha: baseReverse, baseBranch: "master" },
		writeScope: [{ file: "docs" }],
	});
	expect(reverse.overlappingFiles).toEqual(["docs/probe.txt"]);
});

it("triggers the default on-overlap integration check for a file-directory drift collision", async () => {
	const dir = freshGitRepo("steward-drift-fd-e2e");
	const paths = stewardPaths(dir);
	const { rt, bossMessages, gates, boundDirs } = createTestRuntime(dir, "boss-drift-fd-e2e", [
		{ name: "hai", codename: "Hai", role: "worker" },
	]);

	const task = await rt.createTask("hai", "Add docs probe", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["test -f docs/probe.txt"],
			review: "none",
		},
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	const wtDir = boundDirs.get("hai")!;
	mkdirSync(join(wtDir, "docs"), { recursive: true });
	writeFileSync(join(wtDir, "docs", "probe.txt"), "worker probe\n", "utf8");
	commitFile(dir, "docs", "base file\n");

	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-fd-e2e",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Added docs probe" },
		body: renderDeliverableBody({ summary: "Added docs probe" }),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]")), 8_000, "filesystem [ACCEPT BLOCKED]");
	const state = readTaskLedger(paths).get(task.taskId)?.acceptanceState;
	expect(state?.integrationStatus).toBe("conflict");
	expect(state?.integrationConflictFiles).toContain("docs/probe.txt");
});
