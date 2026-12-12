import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshRepo, internals } from "./_worktree-fixture.ts";

function indexFile(dir: string, record: wt.WorktreeRecord): string {
	return join(stewardPaths(dir).root, "worktree-index", `${basename(record.path)}.json`);
}

function setupTeam(dir: string): void {
	const team = loadTeam(stewardPaths(dir));
	hireMembers(team, stewardPaths(dir), [
		{ name: "w1", codename: "Yan", role: "worker", department: "core" },
		{ name: "w2", codename: "Qing", role: "worker", department: "core" },
	]);
	saveTeam(stewardPaths(dir), team);
}

/** Put a PATH shim first that breaks only `git show-ref` with a non-zero, non-1 exit status. */
function installShowRefFailure(dir: string): () => void {
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const binDir = join(dir, ".git-show-ref-failure-bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "git"),
		`#!/bin/sh\nif [ "$1" = "show-ref" ]; then printf '%s\\n' "injected show-ref failure" >&2; exit 3; fi\nexec "${realGit}" "$@"\n`,
	);
	chmodSync(join(binDir, "git"), 0o755);
	const previousPath = process.env.PATH;
	process.env.PATH = `${binDir}:${previousPath ?? ""}`;
	return () => {
		process.env.PATH = previousPath;
	};
}

/** Put a PATH shim first that breaks only the listed Git command, leaving every other probe working. */
function installGitCommandFailure(dir: string, condition: string): () => void {
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const binDir = join(dir, ".git-command-failure-bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "git"),
		`#!/bin/sh\nif ${condition}; then printf '%s\\n' "injected git failure" >&2; exit 3; fi\nexec "${realGit}" "$@"\n`,
	);
	chmodSync(join(binDir, "git"), 0o755);
	const previousPath = process.env.PATH;
	process.env.PATH = `${binDir}:${previousPath ?? ""}`;
	return () => {
		process.env.PATH = previousPath;
	};
}

it("worktree: git unavailable keeps live and dirty worktrees plus their indexes and reports a structured probe failure", async () => {
	const dir = freshRepo("wt-git-unavailable");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const record = wt.createWorktree({ root: dir, taskId: "t-git-unavailable", owner: "w1", department: "core" });
	const dirtyFile = join(record.path, "dirty.txt");
	writeFileSync(dirtyFile, "uncommitted work\n");
	const indexPath = indexFile(dir, record);
	// An empty PATH means every probe fails while a `.git` marker above the state directory proves a repository exists.
	const previousPath = process.env.PATH;
	process.env.PATH = join(dir, ".empty-path");
	mkdirSync(process.env.PATH, { recursive: true });
	try {
		const pruned = runtime.pruneWorktrees({ pruneOrphanBranches: true });
		expect(pruned.ok, "prune must not claim success when Git cannot be queried").toBe(false);
		expect(pruned.failed.join("\n")).toContain("cannot verify the Git state");
		expect((pruned.failedZh ?? []).join("\n")).toContain("已保守保留全部工作树产物");
		expect(existsSync(record.path), "the live checkout must be kept").toBeTruthy();
		expect(existsSync(dirtyFile), "uncommitted files must be kept").toBeTruthy();
		expect(existsSync(indexPath), "the task index must be kept").toBeTruthy();
		const artifacts = wt.pruneStaleWorktreeArtifactsDetailed(dir);
		expect(artifacts.removed, "a failed repository probe must remove nothing").toBe(0);
		expect(artifacts.probeFailures.length, "the failed probe must be surfaced structurally").toBe(1);
		expect(artifacts.probeFailures[0]?.scope).toBe("repository");
	} finally {
		process.env.PATH = previousPath;
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a show-ref execution failure is unknown, not absent: an unmerged branch and its index survive prune with a structured failure", async () => {
	const dir = freshRepo("wt-show-ref-failure");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const record = wt.createWorktree({ root: dir, taskId: "t-show-ref-failure", owner: "w1", department: "core" });
	writeFileSync(join(record.path, "unmerged.txt"), "unmerged work\n");
	wt.git(record.path, ["add", "unmerged.txt"], false);
	wt.git(record.path, ["commit", "-m", "unmerged work"], false);
	// The directory disappears abnormally, but its branch still carries an unmerged commit.
	rmSync(record.path, { recursive: true, force: true });
	const indexPath = indexFile(dir, record);
	const restorePath = installShowRefFailure(dir);
	try {
		const validity = wt.inspectWorktreeValidity(record);
		expect(validity.valid, `an unverifiable gone branch must be kept: ${JSON.stringify(validity)}`).toBe(true);
		const pruned = runtime.pruneWorktrees({ pruneOrphanBranches: true });
		expect(pruned.ok, "a failed ref query must not be reported as a successful cleanup").toBe(false);
		expect(pruned.failed.join("\n")).toContain(`${basename(record.path)}: cannot verify`);
		expect((pruned.failedZh ?? []).join("\n")).toContain("已保守保留其索引");
		expect(existsSync(indexPath), "the index pointing at the unmerged branch must be kept").toBeTruthy();
		const artifacts = wt.pruneStaleWorktreeArtifactsDetailed(dir);
		expect(artifacts.probeFailures.length, "the failed ref probe must be surfaced structurally").toBe(1);
		expect(artifacts.probeFailures[0]?.scope).toBe("worktree-index");
		expect(artifacts.probeFailures[0]?.subject).toBe(basename(record.path));
	} finally {
		restorePath();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${record.branch}`]).ok, "the unmerged branch must still exist").toBeTruthy();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a definitively absent branch still lets regular prune reclaim a gone checkout's index and branch", async () => {
	const dir = freshRepo("wt-absent-branch");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const record = wt.createWorktree({ root: dir, taskId: "t-absent-branch", owner: "w1", department: "core" });
	rmSync(record.path, { recursive: true, force: true });
	try {
		const pruned = runtime.pruneWorktrees({ pruneOrphanBranches: true });
		expect(pruned.ok, `a clean, confirmed-absent checkout should be prunable: ${pruned.message}`).toBeTruthy();
		expect(!existsSync(indexFile(dir, record)), "the index of a confirmed empty checkout should be reclaimed").toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${record.branch}`]).ok, "its empty branch should be deleted").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a real non-git project still reclaims stale artifact directories and indexes", async () => {
	const dir = freshRepo("wt-non-git-prune", false);
	setupTeam(dir);
	const paths = stewardPaths(dir);
	const worktreesDir = join(paths.root, "worktrees");
	const indexDir = join(paths.root, "worktree-index");
	mkdirSync(worktreesDir, { recursive: true });
	mkdirSync(indexDir, { recursive: true });
	const staleDir = join(worktreesDir, "stale-checkout");
	mkdirSync(staleDir, { recursive: true });
	writeFileSync(join(staleDir, "leftover.txt"), "leftover\n");
	writeFileSync(join(indexDir, "stale-checkout.json"), JSON.stringify({ taskId: "stale-checkout", base: "main", createdAt: 0 }));
	try {
		// The index pass runs before the directory pass, so a stale checkout still present during the first pass keeps its index for one more round.
		const first = wt.pruneStaleWorktreeArtifacts(dir);
		expect(first, "non-git cleanup should still reclaim stale artifact directories").toBe(1);
		expect(!existsSync(staleDir), "the stale checkout directory should be removed").toBeTruthy();
		const second = wt.pruneStaleWorktreeArtifacts(dir);
		expect(second, "the now-orphaned index should be reclaimed on the next pass").toBe(1);
		expect(!existsSync(join(indexDir, "stale-checkout.json")), "the stale index should be removed").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: the root finish_task wrap-up keeps a dirty worktree and its index when Git cannot be queried", async () => {
	const dir = freshRepo("wt-root-wrapup-git-unavailable");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const record = wt.createWorktree({ root: dir, taskId: "t-root-wrapup-sweep", owner: "w1" });
	const dirtyFile = join(record.path, "wrapup-dirty.txt");
	writeFileSync(dirtyFile, "uncommitted wrap-up work\n");
	const indexPath = indexFile(dir, record);
	const created = await runtime.createTask("boss", "verify wrap-up cleanup conservatism", "boss");
	expect(created.taskId, JSON.stringify(created)).toBeTruthy();
	const previousPath = process.env.PATH;
	process.env.PATH = join(dir, ".empty-path");
	mkdirSync(process.env.PATH, { recursive: true });
	try {
		const finished = await runtime.finishTask("boss", created.taskId!, { summary: "all accepted" });
		expect(finished.ok, finished.message).toBe(true);
		expect(existsSync(record.path), "root wrap-up must keep the live checkout when Git cannot be queried").toBeTruthy();
		expect(existsSync(dirtyFile), "root wrap-up must keep uncommitted files").toBeTruthy();
		expect(existsSync(indexPath), "root wrap-up must keep the task index").toBeTruthy();
	} finally {
		process.env.PATH = previousPath;
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: force discard reports an unverifiable orphan index as ok:false instead of a successful cleanup", async () => {
	const dir = freshRepo("wt-discard-git-unavailable");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const paths = stewardPaths(dir);
	const indexDir = join(paths.root, "worktree-index");
	mkdirSync(indexDir, { recursive: true });
	const orphanIndex = join(indexDir, "t-orphan-probe.json");
	writeFileSync(orphanIndex, "not valid json\n");
	const previousPath = process.env.PATH;
	process.env.PATH = join(dir, ".empty-path");
	mkdirSync(process.env.PATH, { recursive: true });
	try {
		const dropped = runtime.discardAllWorktrees({ force: true });
		expect(dropped.ok, "force cleanup must not claim success when the Git probe failed").toBe(false);
		expect(dropped.failed.join("\n")).toContain("cannot verify the Git state");
		expect((dropped.failedZh ?? []).join("\n")).toContain("已保守保留全部工作树产物");
		expect(existsSync(orphanIndex), "the unverifiable index must be kept").toBeTruthy();
	} finally {
		process.env.PATH = previousPath;
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a failed repo probe reports 'cannot verify', not a misleading branch mismatch", async () => {
	const dir = freshRepo("wt-probe-wording");
	const record = wt.createWorktree({ root: dir, taskId: "t-probe-wording", owner: "w1" });
	const previousPath = process.env.PATH;
	process.env.PATH = join(dir, ".empty-path");
	mkdirSync(process.env.PATH, { recursive: true });
	try {
		const validity = wt.inspectWorktreeValidity(record);
		expect(validity.reason, `a repo probe failure must be reported as unverifiable: ${JSON.stringify(validity)}`).toContain("cannot verify");
		expect(validity.reason, "a repo probe failure must not be blamed on a branch mismatch").not.toContain("does not match");
		expect(validity.reasonZh).toContain("无法确认");
		const removal = wt.removeWorktree(record);
		expect(removal.reason, `removeWorktree must also report the probe failure: ${JSON.stringify(removal)}`).toContain("cannot verify");
		expect(removal.reason, "removeWorktree must not blame a branch mismatch").not.toContain("does not match");
	} finally {
		process.env.PATH = previousPath;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a failed worktree-list probe is a structured failure, not an empty list", async () => {
	const dir = freshRepo("wt-list-probe-failure");
	const record = wt.createWorktree({ root: dir, taskId: "t-list-probe", owner: "w1" });
	const restorePath = installGitCommandFailure(dir, '[ "$1" = "worktree" ] && [ "$2" = "list" ]');
	try {
		const listed = wt.loadWorktreesDetailed(dir);
		expect(listed.records.some((entry) => entry.taskId === "t-list-probe"), "the index records must still load").toBeTruthy();
		expect(listed.probeFailures.length, `a failed worktree list must be reported: ${JSON.stringify(listed)}`).toBeGreaterThan(0);
		expect(listed.probeFailures[0]?.subject, "a probe failure must carry a subject").toBe("worktree-list");
		expect(listed.probeFailures[0]?.detail, "the failure must say the registered worktrees are unverified").toContain("cannot verify the registered worktrees");
		const artifacts = wt.pruneStaleWorktreeArtifactsDetailed(dir);
		expect(artifacts.probeFailures.some((failure) => failure.detail.includes("pruning stale artifacts")), "artifact pruning must report the failed list probe").toBeTruthy();
		const branches = wt.pruneOrphanStewardBranches(dir, new Set());
		expect(branches.probeFailures.some((failure) => failure.detail.includes("checked out")), "orphan cleanup must report an unverifiable checked-out set").toBeTruthy();
		expect(existsSync(record.path), "a list probe failure must not delete the live checkout").toBeTruthy();
	} finally {
		restorePath();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a failed temporary-branch list probe is reported instead of acting like no branches", async () => {
	const dir = freshRepo("wt-branch-list-probe-failure");
	const branch = "steward/alpha/t-branch-list-probe";
	expect(wt.git(dir, ["branch", branch, "HEAD"]).ok, "the orphan branch should be created").toBeTruthy();
	const restorePath = installGitCommandFailure(dir, '[ "$1" = "for-each-ref" ]');
	try {
		const result = wt.pruneOrphanStewardBranches(dir, new Set(), "default");
		expect(result.probeFailures.length, `a failed branch list must be reported: ${JSON.stringify(result)}`).toBeGreaterThan(0);
		expect(result.probeFailures[0]?.subject).toBe("temporary-branch-list");
		expect(result.probeFailures[0]?.detail).toContain("cannot verify the temporary-branch list");
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok, "the branch must survive an unverifiable list").toBeTruthy();
	} finally {
		restorePath();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a detached HEAD is reported as 'detached', not as an unverifiable branch", async () => {
	const dir = freshRepo("wt-detached-wording");
	const record = wt.createWorktree({ root: dir, taskId: "t-detached-wording", owner: "w1" });
	expect(wt.git(record.path, ["checkout", "--detach"]).ok, "detaching the worktree should succeed").toBeTruthy();
	try {
		const validity = wt.inspectWorktreeValidity(record);
		expect(validity.reason, `a detached HEAD must be named as such: ${JSON.stringify(validity)}`).toContain("detached HEAD");
		expect(validity.reason, "a detached HEAD is not an unverifiable probe").not.toContain("cannot verify");
		expect(validity.reasonZh).toContain("已脱离分支");
		expect(validity.reasonZh).not.toContain("无法确认");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("coordinator: an unverifiable Git state is not misreported as a non-repository", async () => {
	const dir = freshRepo("wt-coordinator-probe-wording");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const previousPath = process.env.PATH;
	process.env.PATH = join(dir, ".empty-path");
	mkdirSync(process.env.PATH, { recursive: true });
	try {
		expect(
			() => internals(runtime).worktrees.requiresDepartmentIsolation("w1", runtime.team, "m1"),
			"an unknown repo probe must fail closed instead of silently skipping department isolation",
		).toThrow(/cannot verify/);
		const ensured = internals(runtime).worktrees.ensureDepartmentWorktree("core", runtime.team);
		expect(ensured.ok).toBe(false);
		expect(ensured.message, `an unknown probe must not be called 'not a git repository': ${JSON.stringify(ensured)}`).toContain("cannot verify");
		expect(ensured.message).not.toContain("not a git repository");
	} finally {
		process.env.PATH = previousPath;
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("coordinator: an unreadable department-worktree HEAD rejects isolation instead of pretending it is detached", async () => {
	const dir = freshRepo("wt-dept-head-unknown");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const ensured = internals(runtime).worktrees.ensureDepartmentWorktree("core", runtime.team);
	expect(ensured.ok, `the department worktree must be ready before probing: ${JSON.stringify(ensured)}`).toBeTruthy();
	if (!ensured.ok) throw new Error(ensured.message);
	const restorePath = installGitCommandFailure(dir, '[ "$1" = "symbolic-ref" ]');
	try {
		let rejection: Error | undefined;
		try {
			internals(runtime).worktrees.requiresDepartmentIsolation("w1", runtime.team, "m1");
		} catch (error) {
			rejection = error as Error;
		}
		expect(rejection, "an unreadable HEAD must reject department isolation, not return false").toBeDefined();
		expect(rejection?.message, `the rejection must say the probe is unverified: ${rejection?.message}`).toContain("cannot verify");
		expect(rejection?.message, "an unreadable HEAD must not be reported as detached").not.toContain("detached HEAD");
	} finally {
		restorePath();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("coordinator: an unreadable main-repository HEAD rejects isolation instead of silently skipping it", async () => {
	const dir = freshRepo("wt-main-head-unknown");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const restorePath = installGitCommandFailure(dir, '[ "$1" = "symbolic-ref" ]');
	try {
		let rejection: Error | undefined;
		try {
			internals(runtime).worktrees.requiresDepartmentIsolation("w1", runtime.team, "m1");
		} catch (error) {
			rejection = error as Error;
		}
		expect(rejection, "an unreadable main HEAD must reject department isolation, not return false").toBeDefined();
		expect(rejection?.message, `the rejection must say the probe is unverified: ${rejection?.message}`).toContain("cannot verify");
		expect(rejection?.message, "an unreadable HEAD must not be reported as detached").not.toContain("detached HEAD");
	} finally {
		restorePath();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("coordinator: a real detached department worktree keeps the original 'no isolation' semantics", async () => {
	const dir = freshRepo("wt-dept-head-detached");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const ensured = internals(runtime).worktrees.ensureDepartmentWorktree("core", runtime.team);
	expect(ensured.ok, `the department worktree must be ready before detaching: ${JSON.stringify(ensured)}`).toBeTruthy();
	if (!ensured.ok) throw new Error(ensured.message);
	const detached = wt.git(ensured.record.path, ["checkout", "--detach"]);
	if (!detached.ok) throw new Error(detached.stderr);
	try {
		expect(
			internals(runtime).worktrees.requiresDepartmentIsolation("w1", runtime.team, "m1"),
			"a genuinely detached department worktree keeps returning false",
		).toBe(false);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a failed `git worktree list` probe is reported as a failed batch item, never as \"nothing to clean up\"", async () => {
	const dir = freshRepo("wt-list-probe-dirty");
	setupTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const record = wt.createWorktree({ root: dir, taskId: "t-list-probe", owner: "w1", department: "core" });
	// Only the batch-listing probe breaks; creation and every single-worktree probe keep working, so the checkout really exists on disk.
	const restorePath = installGitCommandFailure(dir, '[ "$1" = "worktree" ] && [ "$2" = "list" ]');
	try {
		const dropped = internals(runtime).worktrees.discardAllWorktrees({ force: true });
		expect(dropped.ok, "an unverifiable list must not be reported as a successful cleanup").toBe(false);
		expect(dropped.failed.join("\n")).toContain("worktree-list");
		expect((dropped.failedZh ?? []).join("\n")).toContain("工作树列表");
		expect(dropped.message).not.toContain("no isolation directories to clean up");
		expect(dropped.messageZh ?? "").not.toContain("没有待清理的隔离目录");
		expect(record.taskId, "the listed record still goes through the normal drop path").toBeTruthy();

		const settled = await internals(runtime).worktrees.settleAllWorktrees(async () => ({ ok: true, message: "dropped" }), { force: true });
		expect(settled.ok, "the settle batch must inherit the same probe failure").toBe(false);
		expect(settled.failed.join("\n")).toContain("worktree-list");
		expect((settled.failedZh ?? []).join("\n")).toContain("工作树列表");
		expect(settled.message).not.toContain("no isolation directories to clean up");
	} finally {
		restorePath();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
