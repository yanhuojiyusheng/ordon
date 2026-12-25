import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import {
	checkWorktreeToolCall,
	isWorktreeOutOfBoundsWritePath,
} from "../../src/rack/worktree-guard.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import {
	checkpointWorktreeCommit,
	createWorktree,
	headCommitOf,
	listChangedFiles,
	loadWorktreeById,
	loadWorktreesDetailed,
	mergeWorktree,
} from "../../src/workflow/worktree.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown failures.
		}
	}
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup failures.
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
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "src", "b.ts"), "export const b = 1;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

it("ensureWorkflowWorktree creates team-level <state>/worktrees/<wfId> without owner, checkpoints steps incrementally, and squashes cleanly into master", () => {
	const dir = freshGitRepo("steward-wf-wt");
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-wf-wt", deliverToBoss: () => true });
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const first = rt.ensureWorkflowWorktree("wf-demo1", {
		owner: "boss",
	});
	expect(first.ok).toBe(true);
	if (!first.ok) throw new Error(first.message);
	expect(first.created).toBe(true);
	expect(first.record.owner).toBeUndefined();
	expect(first.record.taskId).toBe("wf-demo1");
	expect(first.record.branch).toBe("steward/wf-demo1");
	expect(first.record.path).toContain(join(".pi", "steward", "teams", "default", "worktrees", "wf-demo1"));

	// Re-calling ensureWorkflowWorktree reuses the exact same checkout idempotently.
	const second = rt.ensureWorkflowWorktree("wf-demo1", {
		owner: "boss",
	});
	expect(second.ok).toBe(true);
	if (!second.ok) throw new Error(second.message);
	expect(second.created).toBe(false);
	expect(second.record.path).toBe(first.record.path);

	// Reload from worktree-index sees the team-level workflow worktree intact.
	const loaded = loadWorktreesDetailed(dir, "default");
	expect(loaded.probeFailures).toEqual([]);
	expect(loaded.records.some((r) => r.taskId === "wf-demo1" && r.owner === undefined)).toBe(true);

	const wtPath = first.record.path;
	const step1Start = headCommitOf(wtPath)!;
	expect(step1Start).toMatch(/^[a-f0-9]{40}$/);

	// Step 1 (w1) edits src/a.ts and writes a stray .pi/steward file (which checkpoint must ignore).
	writeFileSync(join(wtPath, "src", "a.ts"), "export const a = 2;\n", "utf8");
	mkdirSync(join(wtPath, ".pi", "steward"), { recursive: true });
	writeFileSync(join(wtPath, ".pi", "steward", "scratch.txt"), "state-ignored\n", "utf8");
	expect(listChangedFiles(wtPath, step1Start)).toEqual(["src/a.ts"]);

	const cp1 = checkpointWorktreeCommit(wtPath, "steward(wf-demo1): step1 with token=sk-secret-12345678901234567890");
	expect(cp1.ok).toBe(true);
	if (!cp1.ok) throw new Error(cp1.reason);
	expect(cp1.committed).toBe(true);
	expect(cp1.head).toBeTruthy();
	expect(cp1.head).not.toBe(step1Start);
	const logMsg1 = gitIn(wtPath, "log", "-1", "--format=%s");
	expect(logMsg1).not.toContain("sk-secret-12345678901234567890");
	// Clean tree checkpoint is a no-op.
	const cpClean = checkpointWorktreeCommit(wtPath, "noop");
	expect(cpClean.ok).toBe(true);
	if (cpClean.ok) expect(cpClean.committed).toBe(false);

	// Step 2 (w2) starts from cp1.head and edits ONLY src/b.ts -> incremental diff does NOT blame w2 for src/a.ts!
	const step2Start = headCommitOf(wtPath)!;
	writeFileSync(join(wtPath, "src", "b.ts"), "export const b = 2;\n", "utf8");
	expect(listChangedFiles(wtPath, step2Start)).toEqual(["src/b.ts"]);
	const cp2 = checkpointWorktreeCommit(wtPath, "steward(wf-demo1): step2");
	expect(cp2.ok).toBe(true);

	// Merging wf-demo1 into master squashes both step checkpoints into ONE single commit.
	const headBeforeMerge = gitIn(dir, "rev-parse", "HEAD");
	const merged = mergeWorktree(first.record, { strategy: "squash", message: "feat: demo1 squashed" });
	expect(merged.ok, merged.reason).toBe(true);
	const commitsAdded = gitIn(dir, "rev-list", "--count", `${headBeforeMerge}..HEAD`);
	expect(commitsAdded).toBe("1");
	expect(readFileSync(join(dir, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
	expect(readFileSync(join(dir, "src", "b.ts"), "utf8")).toBe("export const b = 2;\n");
	expect(existsSync(join(dir, ".pi", "steward", "scratch.txt"))).toBe(false);
});

it("worktree-guard permits personal scratch-* writes from shared <state>/worktrees/<wfId> when ownWorktreesDir is passed, while still blocking siblings and main repo", () => {
	const dir = freshGitRepo("steward-wf-scratch-guard");
	const paths = stewardPaths(dir);
	const sharedWt = createWorktree({ root: dir, taskId: "wf-shared", teamName: "default", allowDirty: true });
	const scratchWt = createWorktree({
		root: dir,
		taskId: "scratch-wf-shared-probe",
		teamName: "default",
		allowDirty: true,
		kind: "scratch",
		owner: "w1",
		ownerGeneration: 1,
		ownerTaskId: "wf-shared",
	});
	const otherWt = createWorktree({
		root: dir,
		taskId: "wf-other",
		teamName: "default",
		allowDirty: true,
	});
	const ownWorktreesDir = join(paths.members, "w1", "worktrees");

	// Without ownWorktreesDir, a path in members/w1/worktrees/scratch-* looks out-of-bounds from shared worktrees/wf-shared.
	expect(
		isWorktreeOutOfBoundsWritePath(join(scratchWt.path, "src/a.ts"), sharedWt.path, true, dir),
	).toBe(true);

	// With ownWorktreesDir supplied (as rack.ts does), personal scratch-* writes AND writeScope checks pass!
	expect(
		isWorktreeOutOfBoundsWritePath(join(scratchWt.path, "src/a.ts"), sharedWt.path, true, dir, ownWorktreesDir),
	).toBe(false);
	expect(
		checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(scratchWt.path, "src/b.ts") } },
			sharedWt.path,
			{ isolated: true, repoRoot: dir, writeScope: ["src/a.ts"], ownWorktreesDir },
		),
	).toBeUndefined();
	expect(
		checkWorktreeToolCall(
			{ toolName: "bash", input: { command: `echo hi > ${join(scratchWt.path, "src/b.ts")}` } },
			sharedWt.path,
			{ isolated: true, repoRoot: dir, ownWorktreesDir },
		),
	).toBeUndefined();

	// Sibling shared worktree and main repo root remain strictly blocked!
	expect(
		checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(otherWt.path, "src/a.ts") } },
			sharedWt.path,
			{ isolated: true, repoRoot: dir, ownWorktreesDir },
		),
	).toMatchObject({ block: true });
	expect(
		checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(dir, "src/a.ts") } },
			sharedWt.path,
			{ isolated: true, repoRoot: dir, ownWorktreesDir },
		),
	).toMatchObject({ block: true });
});

it("pruneWorktrees and dropWorktree respect step worktreeId claims and running workflow records", async () => {
	const dir = freshGitRepo("steward-wf-liveness");
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-wf-live", deliverToBoss: () => true });
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const ensured = rt.ensureWorkflowWorktree("wf-live1", { owner: "boss" });
	expect(ensured.ok).toBe(true);
	if (!ensured.ok) throw new Error(ensured.message);

	// 1. Protect when an active step task holds worktreeId === "wf-live1" with an active run.
	const stepRow: UnifiedTaskRecord = {
		taskId: "t-step-1",
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		state: "active",
		text: "edit a.ts",
		reportPath: join(rt.paths.root, "reports", "t-step-1.md"),
		createdAt: Date.now(),
		worktreeId: "wf-live1",
		worktreeStartCommit: headCommitOf(ensured.record.path),
		run: {
			sessionId: "sess-wf-live",
			sender: "boss",
			generation: 1,
			acceptedAt: Date.now(),
		},
	};
	writeTaskLedger(rt.paths, new Map([[stepRow.taskId, stepRow]]));
	expect(readTaskLedger(rt.paths).get("t-step-1")?.worktreeId).toBe("wf-live1");

	const prunedWhileStepActive = rt.pruneWorktrees();
	expect(prunedWhileStepActive.prunedIds).not.toContain("wf-live1");
	expect(prunedWhileStepActive.kept.some((k) => k.taskId === "wf-live1")).toBe(true);

	const dropWhileStepActive = await rt.discardWorktree("wf-live1");
	expect(dropWhileStepActive.ok).toBe(false);
	expect(dropWhileStepActive.message).toContain("t-step-1");

	// 2. Clear step row, register running workflow in workflows.json -> STILL protected!
	writeTaskLedger(rt.paths, new Map());
	mutateWorkflowLedger(rt.paths, (ledger, markDirty) => {
		const now = Date.now();
		ledger.workflows["wf-live1"] = {
			version: 3,
			id: "wf-live1",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			worktreeId: "wf-live1",
			entryNodes: ["fix"],
			outputNodes: ["fix"],
			status: "running",
			nodes: {
				fix: { id: "fix", kind: "agent", state: "running", pipe: "summary", target: "w1", goal: "edit", activations: 1, updatedAt: now },
			},
			nodeOrder: ["fix"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});
	const prunedWhileWfRunning = rt.pruneWorktrees();
	expect(prunedWhileWfRunning.prunedIds).not.toContain("wf-live1");
	const dropWhileWfRunning = await rt.discardWorktree("wf-live1");
	expect(dropWhileWfRunning.ok).toBe(false);
	expect(dropWhileWfRunning.message).toContain("wf-live1");
});

it("loadWorktreeById resolves single-record index hits and misses cleanly while preserving orphan checkout fallback", () => {
	const dir = freshGitRepo("steward-wt-by-id");
	const paths = stewardPaths(dir);
	const created = createWorktree({ root: dir, taskId: "wf-fast-hit", teamName: "default", allowDirty: true });

	// 1) Direct single-file hit matches full loadWorktreesDetailed record.
	const hit = loadWorktreeById(dir, "wf-fast-hit", "default");
	const full = loadWorktreesDetailed(dir, "default").records.find((r) => r.taskId === "wf-fast-hit");
	expect(hit).toEqual(full);
	expect(hit?.path).toBe(created.path);

	// 2) Clean miss returns undefined.
	expect(loadWorktreeById(dir, "wf-does-not-exist", "default")).toBeUndefined();

	// 3) Deleting the index file leaves an orphan directory on disk: fallback scan still discovers it.
	const indexFile = join(paths.root, "worktree-index", "wf-fast-hit.json");
	expect(existsSync(indexFile)).toBe(true);
	rmSync(indexFile);
	const orphan = loadWorktreeById(dir, "wf-fast-hit", "default");
	expect(orphan?.taskId).toBe("wf-fast-hit");
	expect(orphan?.path).toBe(created.path);

	// 4) Non-Git directory cleanly returns undefined.
	const nonGitDir = mkdtempSync(join(tmpdir(), "steward-wt-nongit-"));
	tmpDirs.push(nonGitDir);
	expect(loadWorktreeById(nonGitDir, "wf-anything", "default")).toBeUndefined();
});
