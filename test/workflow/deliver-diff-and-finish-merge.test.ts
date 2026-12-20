import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireProjectLock } from "../../src/project/lock.ts";
import { createDepartment } from "../../src/team/department.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { formatFacts, readFacts, recordFact } from "../../src/workflow/facts.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory, readPendingWorktreeMergeMarker, readTaskHistory, writePendingWorktreeMergeMarker } from "../../src/workflow/task-history.ts";
import { readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.ts";
import { DELIVER_INLINE_DIFF_MAX_BYTES, formatDeliverWorktreeDiff } from "../../src/workflow/worktree.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n", "utf8");
	gitIn(dir, "add", ".gitignore");
	gitIn(dir, "commit", "-m", "ignore temp marker");
	return dir;
}

function setupRuntime(tag: string, bossPayloads: string[]) {
	const dir = freshGitRepo(tag);
	writeFileSync(join(dir, "app.ts"), "export const version = 1;\n", "utf8");
	gitIn(dir, "add", "app.ts");
	gitIn(dir, "commit", "-m", "init app");

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	return { dir, rt };
}

it("deliver receipt: auto-inlines git --stat and full redacted diff when <= 4 KB, omits body when > 4 KB, and skips non-isolated tasks", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("deliver-inline-diff", bossPayloads);
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") {
			// Small patch (<= 4 KB) with both modified tracked file (including a secret token) and a small untracked file.
			writeFileSync(
				join(wtDir, "app.ts"),
				'export const version = 2;\nexport const token = "ghp_1234567890abcdef1234567890abcdef1234";\n',
				"utf8",
			);
			writeFileSync(join(wtDir, "helper.ts"), "export const ok = true;\n", "utf8");
		} else if (member === "w2") {
			// Large patch (> 4 KB): must inline only `--stat` + cap hint, never the full patch body.
			const bigLines = Array.from({ length: 160 }, (_, i) => `export const line_${i} = "${"x".repeat(40)}";`).join("\n");
			writeFileSync(join(wtDir, "big.ts"), `${bigLines}\n`, "utf8");
		}
		return { status: "done", text: "done" };
	};

	const smallTask = await rt.createTask("w1", "Small isolated fix", "boss", undefined, { isolate: true });
	const largeTask = await rt.createTask("w2", "Large isolated change", "boss", undefined, { isolate: true });
	const readOnlyTask = await rt.createTask("r1", "Read-only review", "boss", undefined, { readOnly: true });
	await rt.settlePending(5_000);
	bossPayloads.length = 0;

	// 1) Small isolated patch -> receipt includes `--stat` + full diff (redacted!) + `finish_task(..., merge: true)` hint.
	const smallReply = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-small",
		generation: 1,
		taskId: smallTask.taskId,
		fields: { summary: "Updated app version and added helper." },
		body: "## Summary\n\nUpdated app version and added helper.",
		expectedVersion: 1,
	});
	expect(smallReply.ok, smallReply.text).toBe(true);
	const smallReceipt = bossPayloads.at(-1) ?? "";
	expect(smallReceipt).toContain(`[git diff · ${smallTask.taskId}`);
	expect(smallReceipt).toContain("app.ts");
	expect(smallReceipt).toContain("untracked (1): helper.ts");
	expect(smallReceipt).toContain("```diff");
	expect(smallReceipt).toContain("+export const version = 2;");
	expect(smallReceipt).toContain("+export const ok = true;");
	expect(smallReceipt, "M13 redaction must mask secrets inside auto-inlined git diffs").not.toContain(
		"ghp_1234567890abcdef1234567890abcdef1234",
	);
	expect(smallReceipt).toContain(`finish_wf({ wfId: "${smallTask.taskId}", merge: true })`);

	// 2) Large isolated patch (> 4 KB) -> receipt includes `--stat` + cap hint, NOT the raw diff fence.
	const largeReply = await rt.handleMemberRpc("w2", {
		kind: "deliver",
		requestId: "del-large",
		generation: 1,
		taskId: largeTask.taskId,
		fields: { summary: "Generated big module." },
		body: "## Summary\n\nGenerated big module.",
		expectedVersion: 1,
	});
	expect(largeReply.ok, largeReply.text).toBe(true);
	const largeReceipt = bossPayloads.at(-1) ?? "";
	expect(largeReceipt).toContain(`[git diff · ${largeTask.taskId}`);
	expect(largeReceipt).toContain("untracked (1): big.ts");
	expect(largeReceipt).toContain(`exceeds ${DELIVER_INLINE_DIFF_MAX_BYTES} B inline cap`);
	expect(largeReceipt).not.toContain("```diff");

	// 3) Read-only / non-isolated task -> no `[git diff` block, plain finish_task hint.
	const roReply = await rt.handleMemberRpc("r1", {
		kind: "deliver",
		requestId: "del-ro",
		generation: 1,
		taskId: readOnlyTask.taskId,
		fields: { summary: "Accepted: looks clean." },
		body: "## Summary\n\nAccepted: looks clean.",
		expectedVersion: 1,
	});
	expect(roReply.ok, roReply.text).toBe(true);
	const roReceipt = bossPayloads.at(-1) ?? "";
	expect(roReceipt).not.toContain("[git diff");
	expect(roReceipt).toContain(`finish_wf({ wfId: "${readOnlyTask.taskId}" })`);

	// 4) Zero-change worktree reports no working-tree changes cleanly.
	const smallWt = rt.worktreeOf(smallTask.taskId)!;
	expect(formatDeliverWorktreeDiff({ ...smallWt, path: join(dir, "nonexistent") })).toBeUndefined();
});

it("finish_task({ merge: true }): atomically merges, cleans worktree, and closes for Boss; keeps task open on conflict; supports batch + no-op", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-boss", bossPayloads);
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") {
			writeFileSync(join(wtDir, "feature-a.ts"), "export const a = 42;\n", "utf8");
		} else if (member === "w2") {
			writeFileSync(join(wtDir, "app.ts"), "export const version = 999;\n", "utf8");
		}
		return { status: "done", text: "done" };
	};

	const rootTask = await rt.createTask("boss", "Ship fixes", "boss", "user");
	const tClean = await rt.createTask("w1", "Add feature A", "boss", undefined, {
		isolate: true,
		parentTaskId: rootTask.taskId,
	});
	const tConflict = await rt.createTask("w2", "Bump app version", "boss", undefined, {
		isolate: true,
		parentTaskId: rootTask.taskId,
	});
	const tReadOnly = await rt.createTask("r1", "Review feature A", "boss", undefined, {
		readOnly: true,
		parentTaskId: rootTask.taskId,
	});
	await rt.settlePending(5_000);

	// Deliver all three tasks.
	for (const [member, taskId] of [
		["w1", tClean.taskId],
		["w2", tConflict.taskId],
		["r1", tReadOnly.taskId],
	] as const) {
		const del = await rt.handleMemberRpc(member, {
			kind: "deliver",
			requestId: `del-${member}`,
			generation: 1,
			taskId,
			fields: { summary: `Done ${member}` },
			body: `## Summary\n\nDone ${member}`,
			expectedVersion: 1,
		});
		expect(del.ok, del.text).toBe(true);
	}

	// Guard checks: merge+cancelled refused; strategy/message without merge refused.
	const badCancel = await rt.finishTask("boss", tClean.taskId, { outcome: "cancelled", merge: true });
	expect(badCancel.ok).toBe(false);
	expect(badCancel.message).toContain("merge: true cannot be combined");
	const badStrategy = await rt.finishTask("boss", tClean.taskId, { outcome: "done", strategy: "no-ff" });
	expect(badStrategy.ok).toBe(false);
	expect(badStrategy.message).toContain("require merge: true");

	// Create a conflicting commit on root master against tConflict's edit to app.ts.
	writeFileSync(join(dir, "app.ts"), "export const version = 777;\n", "utf8");
	gitIn(dir, "add", "app.ts");
	gitIn(dir, "commit", "-m", "conflicting root bump");

	// 1) Conflicting finish_task({ merge: true }) MUST fail AND keep the task open in pending_review + keep worktree.
	const conflictRes = await rt.finishTask("boss", tConflict.taskId, { outcome: "done", merge: true });
	expect(conflictRes.ok, conflictRes.message).toBe(false);
	expect(conflictRes.message).toContain("merge failed (task kept open)");
	expect(rt.assignedTasks.get(tConflict.taskId)?.state, "failed merge must leave the task pending_review").toBe("pending_review");
	expect(rt.worktreeOf(tConflict.taskId), "failed merge must keep the isolated worktree intact").toBeTruthy();

	// Clear the conflict scene left on root before testing the next clean merge.
	gitIn(dir, "reset", "--merge");
	rmSync(join(dir, ".git", "SQUASH_MSG"), { force: true });

	// 2) Clean single-call finish_task({ merge: true, message }) merges into master, removes worktree, and closes the task.
	const cleanWtPath = rt.worktreeOf(tClean.taskId)!.path;
	const cleanRes = await rt.finishTask("boss", tClean.taskId, {
		outcome: "done",
		merge: true,
		message: "feat(a): ship feature a in one call",
	});
	expect(cleanRes.ok, cleanRes.message).toBe(true);
	expect(cleanRes.message).toContain("[merge]");
	expect(rt.assignedTasks.has(tClean.taskId)).toBe(false);
	expect(rt.worktreeOf(tClean.taskId)).toBeUndefined();
	expect(existsSync(cleanWtPath)).toBe(false);
	expect(readFileSync(join(dir, "feature-a.ts"), "utf8")).toBe("export const a = 42;\n");
	expect(gitIn(dir, "log", "-1", "--format=%s")).toBe("feat(a): ship feature a in one call");

	// 3) Cancel the conflicting task + drop its worktree, then batch-finish readOnly + bossRoot with merge: true (idempotent no-op).
	const dropped = await rt.settleWorktree(tConflict.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	const cancelled = await rt.finishTask("boss", tConflict.taskId, { outcome: "cancelled", summary: "superseded" });
	expect(cancelled.ok, cancelled.message).toBe(true);

	const batch = await rt.finishTasks("boss", [rootTask.taskId, tReadOnly.taskId], { outcome: "done", merge: true });
	expect(batch.ok, batch.message).toBe(true);
	expect(rt.assignedTasks.size).toBe(0);
});

it("finish_task({ merge: true }): merge success is recorded and closed even when post-merge cleanup fails, with a cleanup warning instead of a merge failure", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 has no POSIX directory permission semantics, so EACCES cannot be produced");
	if (process.getuid?.() === 0) ctx.skip("as root a 0500 dir does not block recursive deletion, so EACCES cannot be produced");
	const { dir, rt } = setupRuntime("finish-merge-cleanup-incomplete", []);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") writeFileSync(join(wtDir, "feature-cleanup.ts"), "export const cleanup = true;\n", "utf8");
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add cleanup-resilient feature", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-cleanup-incomplete",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const wtPath = rt.worktreeOf(task.taskId)!.path;
	const indexDir = join(rt.paths.root, "worktree-index");
	expect(existsSync(join(indexDir, `${task.taskId}.json`)), "precondition: the worktree index file exists").toBeTruthy();
	// Block the final index removal so git merge and directory deletion succeed while cleanup returns EACCES.
	chmodSync(indexDir, 0o500);
	let res;
	try {
		res = await rt.finishTask("boss", task.taskId, { outcome: "done", merge: true });
	} finally {
		chmodSync(indexDir, 0o755);
	}

	expect(res.ok, res.message).toBe(true);
	expect(res.message, "must not report the landed merge as a merge failure").not.toContain("merge failed (task kept open)");
	expect(res.message, "must state the merge already applied").toContain("the merge is already applied");
	expect(res.message, "must report the incomplete cleanup as a warning").toContain("cleanup was incomplete");
	expect(res.message).toContain("[merge]");
	expect(rt.assignedTasks.has(task.taskId), "the merged task must be closed").toBe(false);
	expect(existsSync(wtPath), "the merged worktree directory must be gone").toBe(false);
	expect(readFileSync(join(dir, "feature-cleanup.ts"), "utf8")).toBe("export const cleanup = true;\n");
	const hist = readTaskHistory(rt.paths).find((h) => h.taskId === task.taskId);
	expect(hist?.mergedAt, "history must record mergedAt even when cleanup was incomplete").toBeTypeOf("number");

	// The leftover index record is reachable by drop and cleans up once permissions are restored.
	expect(rt.worktreeOf(task.taskId)).toBeTruthy();
	const dropped = await rt.settleWorktree(task.taskId, "drop");
	expect(dropped.ok, dropped.message).toBe(true);
	expect(rt.worktreeOf(task.taskId)).toBeUndefined();
});

it("finish_task({ merge: true }): directory/branch cleanup failure still closes as merged and records mergedAt", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 has no POSIX directory permission semantics, so EACCES cannot be produced");
	if (process.getuid?.() === 0) ctx.skip("as root a 0500 dir does not block recursive deletion, so EACCES cannot be produced");
	const { dir, rt } = setupRuntime("finish-merge-branch-cleanup-incomplete", []);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") writeFileSync(join(wtDir, "feature-branch-cleanup.ts"), "export const branchCleanup = true;\n", "utf8");
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add branch-cleanup-resilient feature", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const wt = rt.worktreeOf(task.taskId)!;
	// Pre-commit inside the worktree so the merge needs no new ref write on the temporary branch before cleanup.
	gitIn(wt.path, "add", "feature-branch-cleanup.ts");
	gitIn(wt.path, "commit", "-m", "worker commit");
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-branch-cleanup-incomplete",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const refParts = wt.branch.split("/");
	const refDir = join(dir, ".git", "refs", "heads", ...refParts.slice(0, -1));
	expect(existsSync(join(refDir, refParts.at(-1)!)), "precondition: the temporary branch loose ref exists").toBeTruthy();
	// Remove the worktree directory first, then fail branch deletion so the leftover record still looks "unmerged" by validity.
	chmodSync(refDir, 0o500);
	let res;
	try {
		res = await rt.finishTask("boss", task.taskId, { outcome: "done", merge: true });
	} finally {
		chmodSync(refDir, 0o755);
	}

	expect(res.ok, res.message).toBe(true);
	expect(res.message, "must not report the landed merge as a merge failure").not.toContain("merge failed (task kept open)");
	expect(res.message, "must not be rejected by the stale leftover validity check").not.toContain("still has unsettled changes");
	expect(res.message).toContain("the merge is already applied");
	expect(res.message).toContain("cleanup was incomplete");
	expect(res.message, "the leftover record must be presented as a cleanup warning").toContain("cleanup of the leftover worktree record");
	expect(rt.assignedTasks.has(task.taskId), "the merged task must be closed").toBe(false);
	expect(existsSync(wt.path), "the merged worktree directory must be gone").toBe(false);
	expect(readFileSync(join(dir, "feature-branch-cleanup.ts"), "utf8")).toBe("export const branchCleanup = true;\n");
	const hist = readTaskHistory(rt.paths).find((h) => h.taskId === task.taskId);
	expect(hist?.mergedAt, "history must record mergedAt even when branch cleanup failed").toBeTypeOf("number");

	// The leftover record and still-ahead branch can be cleaned by a forced drop after permissions are restored.
	expect(rt.worktreeOf(task.taskId)).toBeTruthy();
	const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	expect(rt.worktreeOf(task.taskId)).toBeUndefined();
});

it("worktree merge cleanup failure: separate finish_task(done) still closes as merged and records mergedAt", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 has no POSIX directory permission semantics, so EACCES cannot be produced");
	if (process.getuid?.() === 0) ctx.skip("as root a 0500 dir does not block recursive deletion, so EACCES cannot be produced");
	const { dir, rt } = setupRuntime("direct-merge-cleanup-incomplete", []);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") writeFileSync(join(wtDir, "feature-direct-cleanup.ts"), "export const directCleanup = true;\n", "utf8");
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add direct-merge cleanup-resilient feature", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const wt = rt.worktreeOf(task.taskId)!;
	gitIn(wt.path, "add", "feature-direct-cleanup.ts");
	gitIn(wt.path, "commit", "-m", "worker commit");
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-direct-merge-branch-cleanup-incomplete",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const refParts = wt.branch.split("/");
	const refDir = join(dir, ".git", "refs", "heads", ...refParts.slice(0, -1));
	chmodSync(refDir, 0o500);
	let merged;
	try {
		merged = rt.mergeWorktree(task.taskId);
	} finally {
		chmodSync(refDir, 0o755);
	}
	// The merge already landed and records the incomplete cleanup on the open task row.
	expect(merged.ok, merged.message).toBe(true);
	expect(merged.cleanupIncomplete).toBe(true);
	expect(merged.message).toContain("cleanup was incomplete");
	expect(merged.message).toContain("The task can still close as merged");
	expect(rt.worktreeOf(task.taskId), "the leftover worktree record must stay reachable for drop/prune").toBeTruthy();
	expect(existsSync(wt.path), "the merged worktree directory must be gone").toBe(false);
	const rawLedger = JSON.parse(readFileSync(rt.paths.tasks, "utf8")) as { tasks: Array<Record<string, unknown>> };
	expect(rawLedger.tasks.find((t) => t.taskId === task.taskId)).toMatchObject({ mergeCleanupIncomplete: true });

	// The follow-up finish_task(done) must not be rejected by the stale leftover validity check.
	const finished = await rt.finishTask("boss", task.taskId, { outcome: "done" });
	expect(finished.ok, finished.message).toBe(true);
	expect(finished.message).not.toContain("still has unsettled changes");
	expect(finished.message).toContain("cleanup of the leftover worktree record");
	expect(rt.assignedTasks.has(task.taskId), "the merged task must be closed").toBe(false);
	expect(readFileSync(join(dir, "feature-direct-cleanup.ts"), "utf8")).toBe("export const directCleanup = true;\n");
	const hist = readTaskHistory(rt.paths).find((h) => h.taskId === task.taskId);
	expect(hist?.mergedAt, "history must record mergedAt for a landed direct merge").toBeTypeOf("number");

	// The leftover record and still-ahead branch can be cleaned by a forced drop after permissions are restored.
	const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	expect(rt.worktreeOf(task.taskId)).toBeUndefined();
});

it("worktree merge cleanup failure: retrying finish_task({ merge: true }) closes as merged without a second merge", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 has no POSIX directory permission semantics, so EACCES cannot be produced");
	if (process.getuid?.() === 0) ctx.skip("as root a 0500 dir does not block recursive deletion, so EACCES cannot be produced");
	const { dir, rt } = setupRuntime("direct-merge-cleanup-incomplete-retry-merge", []);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") writeFileSync(join(wtDir, "feature-retry-merge.ts"), "export const retryMerge = true;\n", "utf8");
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add retry-merge cleanup-resilient feature", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const wt = rt.worktreeOf(task.taskId)!;
	gitIn(wt.path, "add", "feature-retry-merge.ts");
	gitIn(wt.path, "commit", "-m", "worker commit");
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-direct-merge-retry-cleanup-incomplete",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const refParts = wt.branch.split("/");
	const refDir = join(dir, ".git", "refs", "heads", ...refParts.slice(0, -1));
	chmodSync(refDir, 0o500);
	let merged;
	try {
		merged = rt.mergeWorktree(task.taskId);
	} finally {
		chmodSync(refDir, 0o755);
	}
	expect(merged.ok, merged.message).toBe(true);
	expect(merged.cleanupIncomplete).toBe(true);
	expect(rt.worktreeOf(task.taskId), "the leftover worktree record must stay reachable for drop/prune").toBeTruthy();
	expect(existsSync(wt.path), "the merged worktree directory must be gone").toBe(false);
	const headAfterMerge = gitIn(dir, "rev-parse", "HEAD");
	const logAfterMerge = gitIn(dir, "log", "--format=%s");

	// The standard retry with merge:true must close as merged instead of attempting a second merge on the missing directory.
	const finished = await rt.finishTask("boss", task.taskId, { outcome: "done", merge: true });
	expect(finished.ok, finished.message).toBe(true);
	expect(finished.message, "must not report the landed merge as a merge failure").not.toContain("merge failed (task kept open)");
	expect(finished.message, "must not be rejected by the stale leftover validity check").not.toContain("still has unsettled changes");
	expect(finished.message).toContain("no second merge was attempted");
	expect(finished.message).toContain("cleanup of the leftover worktree record");
	expect(rt.assignedTasks.has(task.taskId), "the already-merged task must be closed").toBe(false);
	expect(gitIn(dir, "rev-parse", "HEAD"), "retry must not create a second merge commit").toBe(headAfterMerge);
	expect(gitIn(dir, "log", "--format=%s"), "retry must not touch the merge history").toBe(logAfterMerge);
	expect(readFileSync(join(dir, "feature-retry-merge.ts"), "utf8")).toBe("export const retryMerge = true;\n");
	const hist = readTaskHistory(rt.paths).find((h) => h.taskId === task.taskId);
	expect(hist?.mergedAt, "history must record mergedAt for a landed direct merge").toBeTypeOf("number");

	// The leftover record and still-ahead branch can be cleaned by a forced drop after permissions are restored.
	const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	expect(rt.worktreeOf(task.taskId)).toBeUndefined();
});

it("worktree merge keeping ignored deliverables: separate finish_task(done) is still refused (no protection bypass)", async () => {
	const { dir, rt } = setupRuntime("direct-merge-unmerged-protection", []);
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\ndist/\n", "utf8");
	gitIn(dir, "add", ".gitignore");
	gitIn(dir, "commit", "-m", "ignore dist deliverables");
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") {
			writeFileSync(join(wtDir, "feature-direct-kept.ts"), "export const kept = true;\n", "utf8");
			mkdirSync(join(wtDir, "dist"), { recursive: true });
			writeFileSync(join(wtDir, "dist", "report.txt"), "kept deliverable\n", "utf8");
		}
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add feature with retained deliverable via direct merge", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-direct-merge-kept-protection",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const wt = rt.worktreeOf(task.taskId)!;
	const merged = rt.mergeWorktree(task.taskId);
	expect(merged.ok, merged.message).toBe(true);
	expect(merged.cleanupIncomplete).toBeUndefined();
	expect(merged.message).toContain("did not enter the merge commit");
	const res = await rt.finishTask("boss", task.taskId, { outcome: "done" });
	expect(res.ok, `a worktree kept for ignored deliverables must not close: ${res.message}`).toBe(false);
	expect(res.message).toContain("still has unsettled changes");
	expect(rt.assignedTasks.has(task.taskId), "the task must stay open while the retained scene needs retrieval").toBe(true);
	expect(existsSync(join(wt.path, "dist", "report.txt")), "the retained deliverable must remain intact").toBe(true);

	const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "cleanup" });
	expect(cancelled.ok, cancelled.message).toBe(true);
});

it("finish_task({ merge: true }): retained unmerged deliverables are still refused after a merge (no protection bypass)", async () => {
	const { dir, rt } = setupRuntime("finish-merge-unmerged-protection", []);
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\ndist/\n", "utf8");
	gitIn(dir, "add", ".gitignore");
	gitIn(dir, "commit", "-m", "ignore dist deliverables");
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") {
			writeFileSync(join(wtDir, "feature-kept.ts"), "export const kept = true;\n", "utf8");
			mkdirSync(join(wtDir, "dist"), { recursive: true });
			writeFileSync(join(wtDir, "dist", "report.txt"), "kept deliverable\n", "utf8");
		}
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add feature with retained deliverable", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-kept-protection",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const wt = rt.worktreeOf(task.taskId)!;
	const res = await rt.finishTask("boss", task.taskId, { outcome: "done", merge: true });
	expect(res.ok, `a worktree kept for ignored deliverables must not close: ${res.message}`).toBe(false);
	expect(res.message).toContain("still has unsettled changes");
	expect(rt.assignedTasks.has(task.taskId), "the task must stay open while the retained scene needs retrieval").toBe(true);
	expect(existsSync(join(wt.path, "dist", "report.txt")), "the retained deliverable must remain intact").toBe(true);

	const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "cleanup" });
	expect(cancelled.ok, cancelled.message).toBe(true);
});

it("finish_task({ merge: true }): generated Python caches do not block worktree cleanup", async () => {
	const { dir, rt } = setupRuntime("finish-merge-generated-cache", []);
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n__pycache__/\n*.pyc\n*.pyo\n.pytest_cache/\n", "utf8");
	gitIn(dir, "add", ".gitignore");
	gitIn(dir, "commit", "-m", "ignore generated caches");
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") {
			writeFileSync(join(wtDir, "cache-fix.ts"), "export const cacheFix = true;\n", "utf8");
			mkdirSync(join(wtDir, "scripts", "__pycache__"), { recursive: true });
			writeFileSync(join(wtDir, "scripts", "__pycache__", "__init__.pyc"), "", "utf8");
			writeFileSync(join(wtDir, "scripts", "__init__.pyc"), "", "utf8");
			mkdirSync(join(wtDir, ".pytest_cache", "v", "cache"), { recursive: true });
			writeFileSync(join(wtDir, ".pytest_cache", "v", "cache", "lastfailed"), "{}", "utf8");
		}
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add cache-fix feature", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-generated-cache",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const wt = rt.worktreeOf(task.taskId)!;
	expect(existsSync(join(wt.path, "scripts", "__pycache__", "__init__.pyc"))).toBe(true);
	const res = await rt.finishTask("boss", task.taskId, { outcome: "done", merge: true });
	expect(res.ok, res.message).toBe(true);
	expect(res.message).not.toContain("still has unsettled changes");
	expect(res.message).toContain("cleaned up");
	expect(rt.worktreeOf(task.taskId), "generated caches must not keep the worktree").toBeUndefined();
	expect(rt.assignedTasks.has(task.taskId)).toBe(false);
	expect(readFileSync(join(dir, "cache-fix.ts"), "utf8")).toBe("export const cacheFix = true;\n");
	expect(existsSync(wt.path)).toBe(false);
});

it("finish_task({ merge: true }): post-merge failure preserves the merge receipt and kept-worktree recovery guidance", async () => {
	const { dir, rt } = setupRuntime("finish-merge-kept-receipt", []);
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\ndist/\n", "utf8");
	gitIn(dir, "add", ".gitignore");
	gitIn(dir, "commit", "-m", "ignore dist deliverables");
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") {
			writeFileSync(join(wtDir, "feature-kept-receipt.ts"), "export const kept = true;\n", "utf8");
			mkdirSync(join(wtDir, "dist"), { recursive: true });
			writeFileSync(join(wtDir, "dist", "report.txt"), "kept deliverable\n", "utf8");
		}
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add feature with retained deliverable", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-kept-receipt",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const wt = rt.worktreeOf(task.taskId)!;
	const res = await rt.finishTask("boss", task.taskId, { outcome: "done", merge: true });
	expect(res.ok).toBe(false);
	expect(res.message).toContain("still has unsettled changes");
	expect(res.message).toContain("[merge] ");
	expect(res.message).toContain("did not enter the merge commit");
	expect(res.message).toContain("dist/report.txt");
	expect(res.message).toContain("the isolation directory is kept");
	expect(res.message).toContain('strategy: "no-ff"');
	expect(res.message).toContain("force: true");
	expect(res.message, "must not claim a kept worktree is already settled").not.toContain("worktree is already settled");
	expect(res.message).not.toContain("no second merge is needed");
	expect(rt.assignedTasks.has(task.taskId)).toBe(true);
	expect(existsSync(join(wt.path, "dist", "report.txt"))).toBe(true);

	const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "cleanup" });
	expect(cancelled.ok, cancelled.message).toBe(true);
});

it("finish_task({ merge: true }): manager merges subordinate worktree into department main branch and closes via member RPC", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-manager", bossPayloads);
	hireMembers(rt.team, rt.paths, [{ name: "m1", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(rt.team, rt.paths, { name: "dev", manager: "m1" });
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev", manager: "m1" },
	]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "w1") {
			writeFileSync(join(wtDir, "dept-fix.ts"), "export const deptFix = true;\n", "utf8");
		}
		return { status: "done", text: "done" };
	};

	const ensured = rt.ensureDepartmentWorktree("dev", { owner: "m1" });
	expect(ensured.ok).toBe(true);
	if (!ensured.ok) return;
	const deptWtPath = ensured.record.path;

	const subTask = await rt.createTask("w1", "Implement dept fix", "m1", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const del = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-w1-dept",
		generation: 1,
		taskId: subTask.taskId,
		fields: { summary: "Added dept-fix.ts" },
		body: "## Summary\n\nAdded dept-fix.ts",
		expectedVersion: 1,
	});
	expect(del.ok, del.text).toBe(true);

	const subWt = rt.worktreeOf(subTask.taskId);
	expect(subWt, "subordinate write task should have its own isolated worktree").toBeTruthy();

	const rpcFinish = await rt.handleMemberRpc("m1", {
		kind: "finish_wf",
		requestId: "fin-m1-merge",
		generation: 1,
		wfId: subTask.taskId,
		outcome: "done",
		merge: true,
	});
	expect(rpcFinish.ok, rpcFinish.text).toBe(true);
	expect(rpcFinish.text).toContain("[merge]");
	expect(rt.assignedTasks.has(subTask.taskId)).toBe(false);
	expect(rt.worktreeOf(subTask.taskId)).toBeUndefined();
	expect(readFileSync(join(deptWtPath, "dept-fix.ts"), "utf8")).toBe("export const deptFix = true;\n");
	// Root main branch stays untouched until boss merges the department branch.
	expect(existsSync(join(dir, "dept-fix.ts"))).toBe(false);

	// Manager cannot pass boss-only strategy/message to finishTask directly.
	const badMgrOpts = await rt.finishTask("m1", "t-nonexistent", { outcome: "done", merge: true, strategy: "squash" });
	expect(badMgrOpts.ok).toBe(false);
});

it("finish_task({ merge: true }): refuses an unreported shared-turn ticket before merging (no merge side effect on refusal)", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-pre-gate", bossPayloads);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		writeFileSync(join(wtDir, "pre-gate.ts"), "export const preGate = true;\n", "utf8");
		return { status: "done", text: "done" };
	};

	const t = await rt.createTask("w1", "Pre-gate change", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	expect(rt.worktreeOf(t.taskId), "isolated worktree exists").toBeTruthy();

	// Simulate an unreported concurrent ticket riding in a shared turn: the finish must be refused BEFORE any merge,
	// leaving root untouched and the worktree in place (previously it merged first and rejected afterwards).
	const pendingEntry = { taskId: t.taskId, target: "w1", assigner: "boss", text: "Pre-gate change", cancellation: new AbortController() };
	const internals = rt as unknown as { pending: Map<string, unknown>; concurrentTasks: Set<string> };
	internals.pending.set(t.taskId, pendingEntry);
	internals.concurrentTasks.add(t.taskId);
	const res = await rt.finishTask("boss", t.taskId, { outcome: "done", merge: true });
	expect(res.ok).toBe(false);
	expect(res.message).toContain("still running it in the shared turn");
	expect(res.message).not.toContain("[merge already applied]");
	expect(existsSync(join(dir, "pre-gate.ts")), "the refused finish must not have merged into master").toBe(false);
	expect(rt.worktreeOf(t.taskId), "the refused finish must keep the worktree intact").toBeTruthy();
	expect(rt.assignedTasks.has(t.taskId), "the refused finish must keep the task open").toBe(true);

	internals.pending.delete(t.taskId);
	internals.concurrentTasks.delete(t.taskId);
	const cancelled = await rt.finishTask("boss", t.taskId, { outcome: "cancelled" });
	expect(cancelled.ok, cancelled.message).toBe(true);
});

it("finish_task: a merged worktree's fact has no pending-merge marker and a dropped worktree's fact stays removed", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-facts", bossPayloads);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	let fileSeq = 0;
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		fileSeq += 1;
		writeFileSync(join(wtDir, `facts-${fileSeq}.ts`), `export const facts_${fileSeq} = true;\n`, "utf8");
		return { status: "done", text: "done" };
	};

	const deliverTask = async (taskId: string, requestId: string) => {
		const del = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId,
			generation: 1,
			taskId,
			fields: { summary: `Done ${taskId}` },
			body: `## Summary\n\nDone ${taskId}`,
			expectedVersion: 1,
		});
		expect(del.ok, del.text).toBe(true);
	};

	// 1) finish_task(merge: true) writes the shared fact without the pending-merge branch marker.
	const tMerge = await rt.createTask("w1", "Merge facts task", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const mergeBranch = rt.worktreeOf(tMerge.taskId)?.branch;
	expect(mergeBranch, "the isolated task must start with a worktree").toBeTruthy();
	await deliverTask(tMerge.taskId, "del-facts-merge");
	const merged = await rt.finishTask("boss", tMerge.taskId, { outcome: "done", merge: true });
	expect(merged.ok, merged.message).toBe(true);
	const factsAfterMerge = readFacts(rt.paths);
	const mergedFact = factsAfterMerge.find((fact) => fact.taskId === tMerge.taskId);
	expect(mergedFact, "the merged task still writes its shared fact").toBeTruthy();
	expect(mergedFact?.worktreeBranch, "a merged worktree must not keep the pending-merge branch marker").toBeUndefined();
	expect(formatFacts(factsAfterMerge), "[FACTS] must not show a merged task as pending merge").not.toContain("(pending merge)");

	// 2) A worktree dropped before closeout keeps its fact removed; closing the task must not restore it.
	const tDrop = await rt.createTask("w1", "Drop facts task", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const dropBranch = rt.worktreeOf(tDrop.taskId)?.branch;
	expect(dropBranch, "the isolated drop task must start with a worktree").toBeTruthy();
	await deliverTask(tDrop.taskId, "del-facts-drop");
	recordFact(rt.paths, {
		taskId: tDrop.taskId,
		member: "w1",
		codename: "Aria",
		goal: "drop facts goal",
		summary: "drop facts summary",
		report: `${tDrop.taskId}.md`,
		worktreeBranch: dropBranch,
		at: 1,
	});
	expect(readFacts(rt.paths).some((fact) => fact.taskId === tDrop.taskId), "the pre-drop fact must exist").toBe(true);
	const dropped = await rt.settleWorktree(tDrop.taskId, "drop", { force: true });
	expect(dropped.ok, dropped.message).toBe(true);
	expect(!readFacts(rt.paths).some((fact) => fact.taskId === tDrop.taskId), "drop removes the shared fact").toBe(true);
	const closed = await rt.finishTask("boss", tDrop.taskId, { outcome: "done", summary: "closed after drop" });
	expect(closed.ok, closed.message).toBe(true);
	const factsAfterDropClose = readFacts(rt.paths);
	expect(!factsAfterDropClose.some((fact) => fact.taskId === tDrop.taskId), "closing a dropped-worktree task must not restore its fact").toBe(true);
	expect(formatFacts(factsAfterDropClose), "[FACTS] must not show a dropped worktree").not.toContain(tDrop.taskId);
});

it("finish_task({ merge: true }): post-merge settlement failure reports the merge as already applied, never rolls Git back, and retry closes", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-post-fail", bossPayloads);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		writeFileSync(join(wtDir, "post-fail.ts"), "export const postFail = true;\n", "utf8");
		return { status: "done", text: "done" };
	};

	const t = await rt.createTask("w1", "Post-fail change", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const del = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-w1-post-fail",
		generation: 1,
		taskId: t.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(del.ok, del.text).toBe(true);

	// Fail the stage-2 ledger transaction (the 1st call is the pre-merge ledger preflight, the 2nd is the close write).
	const taskController = (rt as unknown as { tasks: { mutateAssignedTasks: (...args: unknown[]) => unknown } }).tasks;
	const originalMethod = taskController.mutateAssignedTasks;
	let mutateCalls = 0;
	taskController.mutateAssignedTasks = (...args: unknown[]) => {
		mutateCalls += 1;
		if (mutateCalls === 2) throw new Error("simulated ledger write failure");
		return originalMethod.apply(taskController, args);
	};

	const failed = await rt.finishTask("boss", t.taskId, { outcome: "done", merge: true });
	expect(failed.ok).toBe(false);
	expect(failed.message).toContain("simulated ledger write failure");
	expect(failed.message, "must disclose that the merge already landed and was not rolled back").toContain("[merge already applied]");
expect(failed.message, "must preserve the merge receipt note").toContain("[merge] merged back into master");
expect(failed.message, "must give the already-settled retry hint when the worktree was cleaned").toContain("the worktree is already settled");
	expect(failed.message).toContain(`finish_wf({ wfId: "${t.taskId}", outcome: "done" })`);
	expect(failed.message).not.toMatch(/\b(?:create_task|update_task|finish_task|get_task)\b/);
	// Git was not rolled back: the merged file is on master and the task row is still open.
	expect(readFileSync(join(dir, "post-fail.ts"), "utf8")).toBe("export const postFail = true;\n");
	expect(rt.assignedTasks.has(t.taskId), "settlement failure keeps the task open for retry").toBe(true);
	expect(rt.worktreeOf(t.taskId), "the merged worktree is already settled").toBeUndefined();

	taskController.mutateAssignedTasks = originalMethod;
	const retried = await rt.finishTask("boss", t.taskId, { outcome: "done" });
	expect(retried.ok, retried.message).toBe(true);
	expect(rt.assignedTasks.has(t.taskId)).toBe(false);
	// No second merge commit: retry only closed the already-settled ticket.
	const mergeCommits = gitIn(dir, "log", "--format=%s")
		.split("\n")
		.filter((subject) => subject.includes(t.taskId));
	expect(mergeCommits.length, `expected exactly one merge commit, got ${JSON.stringify(mergeCommits)}`).toBe(1);
});

it("finish_task({ merge: true }): a post-merge shutdown persists a pending marker so a restarted retry archives mergedAt, clears FACTS pending-merge, and releases downstream `merged` dependents", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-shutdown-marker", bossPayloads);
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			writeFileSync(join(boundDirs.get(member) ?? dir, "shutdown-merge.ts"), "export const shutdownMerge = true;\n", "utf8");
		}
		return { status: "done", text: "done" };
	};

	const upstream = await rt.createTask("w1", "Shutdown merge upstream", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const del = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-shutdown-marker",
		generation: 1,
		taskId: upstream.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(del.ok, del.text).toBe(true);
	const downstream = await rt.createTask("w2", "Dependent on merged upstream", "boss", undefined, {
		dependsOn: [{ taskId: upstream.taskId, condition: "merged" }],
	});
	expect(downstream.waitingDependency).toBe(true);

	const originalSettle = rt.settleWorktree.bind(rt);
	let shutdownInjected = false;
	(rt as unknown as { settleWorktree: typeof rt.settleWorktree }).settleWorktree = async (taskId, action, options) => {
		const res = await originalSettle(taskId, action, options);
		if (!shutdownInjected && res.ok && action === "merge" && taskId === upstream.taskId) {
			shutdownInjected = true;
			(rt as unknown as { closing: boolean }).closing = true;
		}
		return res;
	};

	const failed = await rt.finishTask("boss", upstream.taskId, { outcome: "done", merge: true });
	expect(failed.ok).toBe(false);
	expect(failed.message).toContain("Settlement skipped: steward is shutting down");
	expect(failed.message).toContain("[merge already applied]");
	expect(failed.message).not.toContain("[merge state not recorded]");
	expect(readFileSync(join(dir, "shutdown-merge.ts"), "utf8")).toBe("export const shutdownMerge = true;\n");
	expect(rt.worktreeOf(upstream.taskId)).toBeUndefined();
	// The in-process closing branch skipped the ledger, so the open row on disk has no mergedAt yet.
	expect(readTaskLedger(rt.paths).get(upstream.taskId)?.mergedAt).toBeUndefined();
	(rt as unknown as { closing: boolean }).closing = false;
	await rt.stopAndWait();

	const restarted = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-shutdown-restarted",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(restarted);
	restarted.pool.say = async () => {};
	restarted.pool.insert = async () => "";
	restarted.pool.setMemberDir = async () => {};
	restarted.pool.releaseMemberDir = async () => {};
	const restartedStarted: string[] = [];
	restarted.pool.runTask = async (member) => {
		restartedStarted.push(member);
		return { status: "done", text: "done" };
	};
	restarted.start();
	const retried = await restarted.finishTask("boss", upstream.taskId, { outcome: "done" });
	expect(retried.ok, retried.message).toBe(true);
	const history = readTaskHistory(restarted.paths).find((h) => h.taskId === upstream.taskId);
	expect(history?.mergedAt, "restart retry must archive the mergedAt recovered from the pending marker").toBeTypeOf("number");
	const fact = readFacts(restarted.paths).find((item) => item.taskId === upstream.taskId);
	expect(fact, "closeout must write the merged task fact").toBeTruthy();
	expect(fact?.worktreeBranch, "the recovered merged fact must not keep a pending-merge branch marker").toBeUndefined();
	expect(formatFacts(readFacts(restarted.paths))).not.toContain("(pending merge)");
	expect(readPendingWorktreeMergeMarker(restarted.paths, upstream.taskId), "the marker must be cleared after close").toBeUndefined();
	const waitW2 = Date.now() + 5_000;
	while (Date.now() < waitW2 && !restartedStarted.includes("w2")) await new Promise((r) => setTimeout(r, 15));
	expect(restartedStarted, "downstream waiting on merged must auto-activate after the recovered close").toContain("w2");
	const downstreamRow = readTaskLedger(restarted.paths).get(downstream.taskId)!;
	expect(downstreamRow.waitingDependency).toBeUndefined();
	expect(downstreamRow.dependencyBlock).toBeUndefined();
});

it("finish_task({ merge: true }): a post-merge ledger outage persists a pending marker; when marker storage also fails the receipt says the merge state was not recorded", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-ledger-outage-marker", bossPayloads);
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	let fileSeq = 0;
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			fileSeq += 1;
			writeFileSync(join(boundDirs.get(member) ?? dir, `outage-${fileSeq}.ts`), `export const outage${fileSeq} = true;\n`, "utf8");
		}
		return { status: "done", text: "done" };
	};

	const deliverTask = async (taskId: string, requestId: string) => {
		const del = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId,
			generation: 1,
			taskId,
			fields: { summary: "Done" },
			body: "## Summary\n\nDone",
			expectedVersion: 1,
		});
		expect(del.ok, del.text).toBe(true);
	};

	const taskController = (rt as unknown as { tasks: { mutateAssignedTasks: (...args: unknown[]) => unknown } }).tasks;
	const originalMutate = taskController.mutateAssignedTasks;
	const originalSettle = rt.settleWorktree.bind(rt);
	let ledgerDownAfterMerge = false;
	taskController.mutateAssignedTasks = (...args: unknown[]) => {
		if (ledgerDownAfterMerge) throw new Error("simulated ledger outage after merge");
		return originalMutate.apply(taskController, args);
	};
	(rt as unknown as { settleWorktree: typeof rt.settleWorktree }).settleWorktree = async (taskId, action, options) => {
		const res = await originalSettle(taskId, action, options);
		if (res.ok && action === "merge") ledgerDownAfterMerge = true;
		return res;
	};

	const tMarked = await rt.createTask("w1", "Ledger outage merge", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	await deliverTask(tMarked.taskId, "del-outage-marker");
	const failed = await rt.finishTask("boss", tMarked.taskId, { outcome: "done", merge: true });
	expect(failed.ok).toBe(false);
	expect(failed.message).toContain("simulated ledger outage after merge");
	expect(failed.message).toContain("[merge already applied]");
	expect(failed.message).not.toContain("[merge state not recorded]");
	expect(readTaskLedger(rt.paths).get(tMarked.taskId)?.mergedAt).toBeUndefined();
	ledgerDownAfterMerge = false;
	await rt.stopAndWait();

	const restarted = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-outage-restarted",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(restarted);
	restarted.pool.say = async () => {};
	restarted.pool.insert = async () => "";
	restarted.pool.setMemberDir = async () => {};
	restarted.pool.releaseMemberDir = async () => {};
	restarted.pool.runTask = async () => ({ status: "done", text: "done" });
	restarted.start();
	const retried = await restarted.finishTask("boss", tMarked.taskId, { outcome: "done" });
	expect(retried.ok, retried.message).toBe(true);
	expect(readTaskHistory(restarted.paths).find((h) => h.taskId === tMarked.taskId)?.mergedAt).toBeTypeOf("number");
});

it("finish_task({ merge: true }): when the ledger and pending-marker storage both fail after a landed merge, the receipt explicitly says the merge state was not recorded", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-unrecorded", bossPayloads);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			writeFileSync(join(boundDirs.get(member) ?? dir, "unrecorded.ts"), "export const unrecorded = true;\n", "utf8");
		}
		return { status: "done", text: "done" };
	};
	const t = await rt.createTask("w1", "Unrecordable merge", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const del = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-unrecorded",
		generation: 1,
		taskId: t.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(del.ok, del.text).toBe(true);
	// Occupy the marker path with a directory so the fallback marker write fails too.
	mkdirSync(join(rt.paths.logs, "pending-worktree-merges.json"), { recursive: true });

	const taskController = (rt as unknown as { tasks: { mutateAssignedTasks: (...args: unknown[]) => unknown } }).tasks;
	const originalMutate = taskController.mutateAssignedTasks;
	const originalSettle = rt.settleWorktree.bind(rt);
	let ledgerDownAfterMerge = false;
	taskController.mutateAssignedTasks = (...args: unknown[]) => {
		if (ledgerDownAfterMerge) throw new Error("simulated ledger outage for unrecorded merge");
		return originalMutate.apply(taskController, args);
	};
	(rt as unknown as { settleWorktree: typeof rt.settleWorktree }).settleWorktree = async (taskId, action, options) => {
		const res = await originalSettle(taskId, action, options);
		if (res.ok && action === "merge") ledgerDownAfterMerge = true;
		return res;
	};
	const failed = await rt.finishTask("boss", t.taskId, { outcome: "done", merge: true });
	expect(failed.ok).toBe(false);
	expect(failed.message).toContain("simulated ledger outage for unrecorded merge");
	expect(failed.message).toContain("[merge already applied]");
	expect(failed.message, "when no state path can be written the receipt must say so explicitly").toContain(
		"[merge state not recorded]",
	);
});

it("finish_task({ merge: true }): retry close under task-history lock contention keeps the pending marker and recovers the archived mergedAt on a later retry", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-history-lock-marker", bossPayloads);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			writeFileSync(join(boundDirs.get(member) ?? dir, "history-lock.ts"), "export const historyLock = true;\n", "utf8");
		}
		return { status: "done", text: "done" };
	};
	const t = await rt.createTask("w1", "History lock merge TOKEN=supersecretvalue123", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const del = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-history-lock",
		generation: 1,
		taskId: t.taskId,
		fields: { summary: "Done TOKEN=deliverSecretValue456" },
		body: "## Summary\n\nDone TOKEN=deliverSecretValue456",
		expectedVersion: 1,
	});
	expect(del.ok, del.text).toBe(true);

	// First create a durable pending marker via the post-merge ledger-outage failure path.
	const taskController = (rt as unknown as { tasks: { mutateAssignedTasks: (...args: unknown[]) => unknown } }).tasks;
	const originalMutate = taskController.mutateAssignedTasks;
	const originalSettle = rt.settleWorktree.bind(rt);
	let ledgerDownAfterMerge = false;
	taskController.mutateAssignedTasks = (...args: unknown[]) => {
		if (ledgerDownAfterMerge) throw new Error("simulated ledger outage before history-lock retry");
		return originalMutate.apply(taskController, args);
	};
	(rt as unknown as { settleWorktree: typeof rt.settleWorktree }).settleWorktree = async (taskId, action, options) => {
		const res = await originalSettle(taskId, action, options);
		if (res.ok && action === "merge") ledgerDownAfterMerge = true;
		return res;
	};
	const failed = await rt.finishTask("boss", t.taskId, { outcome: "done", merge: true });
	expect(failed.ok).toBe(false);
	expect(failed.message).toContain("[merge already applied]");
	taskController.mutateAssignedTasks = originalMutate;
	(rt as unknown as { settleWorktree: typeof rt.settleWorktree }).settleWorktree = originalSettle;
	expect(readPendingWorktreeMergeMarker(rt.paths, t.taskId), "the failed first close must have written the fallback marker").toBeDefined();

	const releaseHistoryLock = acquireProjectLock(join(rt.paths.locks, "task-history.sqlite"), "exclusive");
	let busyRetry: Awaited<ReturnType<typeof rt.finishTask>>;
	try {
		busyRetry = await rt.finishTask("boss", t.taskId, { outcome: "done", summary: "close API_KEY=closeSecretValue789" });
	} finally {
		releaseHistoryLock();
	}
	expect(busyRetry.ok, busyRetry.message).toBe(true);
	expect(busyRetry.message, "the receipt must expose the unpersisted history write").toContain("[history not persisted]");
	expect(readTaskLedger(rt.paths).get(t.taskId), "the ledger row is closed even though history was busy").toBeUndefined();
	expect(readTaskHistory(rt.paths).find((h) => h.taskId === t.taskId), "history is still missing while the lock was held").toBeUndefined();
	expect(readPendingWorktreeMergeMarker(rt.paths, t.taskId), "the pending marker must be kept when history did not land").toBeDefined();
	const markerRaw = readFileSync(join(rt.paths.logs, "pending-worktree-merges.json"), "utf8");
	expect(markerRaw, "the pending marker snapshot must be M13-redacted").not.toContain("supersecretvalue123");
	expect(markerRaw).not.toContain("deliverSecretValue456");
	expect(markerRaw).not.toContain("closeSecretValue789");
	expect(markerRaw).toContain("[REDACTED]");

	// With the history lock free, a later retry consumes the marker and appends the archived history row with mergedAt.
	const recovered = await rt.finishTask("boss", t.taskId, { outcome: "done" });
	expect(recovered.ok, recovered.message).toBe(true);
	expect(recovered.message).toContain("Recovered landed merge");
	const history = readTaskHistory(rt.paths).find((h) => h.taskId === t.taskId);
	expect(history?.mergedAt, "the marker-held history snapshot must restore mergedAt").toBeTypeOf("number");
	expect(history?.text ?? "").not.toContain("supersecretvalue123");
	expect(history?.text ?? "").toContain("TOKEN=[REDACTED]");
	expect(readPendingWorktreeMergeMarker(rt.paths, t.taskId), "the marker is cleared once history lands").toBeUndefined();
});

it("finish_task({ merge: true }): a pending marker whose task row was already closed by another front-end patches archived history, clears the marker, and releases downstream merged dependents", async () => {
	const bossPayloads: string[] = [];
	const { dir, rt } = setupRuntime("finish-merge-closed-marker-recovery", bossPayloads);
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	const started: string[] = [];
	rt.pool.runTask = async (member) => {
		started.push(member);
		if (member === "w1") {
			writeFileSync(join(boundDirs.get(member) ?? dir, "closed-marker.ts"), "export const closedMarker = true;\n", "utf8");
		}
		return { status: "done", text: "done" };
	};
	const upstream = await rt.createTask("w1", "Closed marker upstream", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const del = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-closed-marker",
		generation: 1,
		taskId: upstream.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(del.ok, del.text).toBe(true);
	const downstream = await rt.createTask("w2", "Dependent on closed upstream", "boss", undefined, {
		dependsOn: [{ taskId: upstream.taskId, condition: "merged" }],
	});
	expect(downstream.waitingDependency).toBe(true);

	// Simulate another front-end closing the row first without mergedAt, while the landed-merge marker still exists.
	const ledger = readTaskLedger(rt.paths);
	const rec = ledger.get(upstream.taskId)!;
	ledger.delete(upstream.taskId);
	writeTaskLedger(rt.paths, ledger);
	const mergedAt = Date.now() - 1_000;
	appendTaskHistory(rt.paths, {
		version: 1,
		taskId: upstream.taskId,
		assigner: rec.assigner,
		assignerLabel: rec.assignerLabel,
		target: rec.target,
		targetLabel: "Aria",
		targetRole: "worker",
		department: "",
		text: rec.text,
		outcome: "done",
		createdAt: rec.createdAt,
		finishedAt: mergedAt,
		durationMs: 1,
		closedBy: "boss",
		closedByLabel: "boss",
		...(rec.worktreeBranch ? { worktreeBranch: rec.worktreeBranch } : {}),
		reportPath: rec.reportPath,
	});
	expect(writePendingWorktreeMergeMarker(rt.paths, upstream.taskId, { mergedAt })).toBe(true);

	const recovered = await rt.finishTask("boss", upstream.taskId, { outcome: "done" });
	expect(recovered.ok, recovered.message).toBe(true);
	expect(recovered.message).toContain("Recovered landed merge for already-closed task");
	const history = readTaskHistory(rt.paths).find((h) => h.taskId === upstream.taskId);
	expect(history?.mergedAt, "the closed history row must receive mergedAt from the marker").toBe(mergedAt);
	expect(readPendingWorktreeMergeMarker(rt.paths, upstream.taskId), "the orphan marker must be cleared after recovery").toBeUndefined();
	const waitW2 = Date.now() + 5_000;
	while (Date.now() < waitW2 && !started.includes("w2")) await new Promise((r) => setTimeout(r, 15));
	expect(started, "downstream waiting on merged must auto-activate after history recovery").toContain("w2");
	const downstreamRow = readTaskLedger(rt.paths).get(downstream.taskId)!;
	expect(downstreamRow.waitingDependency).toBeUndefined();
	expect(downstreamRow.dependencyBlock).toBeUndefined();
});
