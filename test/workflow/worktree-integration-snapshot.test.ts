import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { bossActiveWorktreeEditGuard } from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createBgTaskTool } from "../../src/tools/boss/bg-task.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import { executeMemberWorktree } from "../../src/workflow/delivery/member-rpc.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import {
	createWorktree,
	inspectSnapshotDrift,
	isSnapshotWorktree,
} from "../../src/workflow/worktree.js";

const tempDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length) {
		try {
			await runtimes.pop()!.stop();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-integration-snapshot-"));
	tempDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "base.txt"), "base-v1\n");
	writeFileSync(join(dir, "shared.txt"), ["line-1", "line-2", "line-3", "line-4", "line-5", ""].join("\n"));
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

function createRuntime(dir: string, bossMessages: string[] = []): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
		idleCoalesceMs: 0,
	});
	runtimes.push(rt);
	return rt;
}

function fakeCtx(): ExtensionToolContext {
	return {} as ExtensionToolContext;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 40));
	}
	throw new Error("Timed out waiting for condition");
}

function listBranches(dir: string): string[] {
	return git(dir, ["branch", "--format=%(refname:short)"])
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
}

describe("worktree integration snapshots (action: snapshot + bg_task snapshotId)", () => {
	it("materializes clean multi-workflow combination as detached branch-free snapshot, shows provenance, does not block root edits, and refuses merge/sync", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		const wtB = createWorktree({ root: dir, taskId: "wf-b", owner: "alice" });
		const wtC = createWorktree({ root: dir, taskId: "wf-c", owner: "alice" });

		writeFileSync(join(wtA.path, "a.txt"), "from-A\n");
		git(wtA.path, ["add", "."]);
		git(wtA.path, ["commit", "-m", "wf-a"]);

		writeFileSync(join(wtB.path, "b.txt"), "from-B\n");
		git(wtB.path, ["add", "."]);
		git(wtB.path, ["commit", "-m", "wf-b"]);

		writeFileSync(join(wtC.path, "c.txt"), "from-C\n");
		git(wtC.path, ["add", "."]);
		git(wtC.path, ["commit", "-m", "wf-c"]);

		const branchesBefore = listBranches(dir);
		const rootHeadBefore = git(dir, ["rev-parse", "HEAD"]);

		const rt = createRuntime(dir);
		const wtTool = createWorktreeTool(() => rt);
		const created = await wtTool.execute(
			"snap-1",
			{ action: "snapshot", ids: ["wf-a", "wf-b", "wf-c"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(created.isError).toBeFalsy();
		const details = created.details as {
			ok: boolean;
			snapshotId?: string;
			path?: string;
			treeSha?: string;
			verdict?: string;
			inputs?: Array<{ id: string; commit: string }>;
		};
		expect(details.ok).toBe(true);
		expect(details.verdict).toBe("clean");
		expect(details.snapshotId).toMatch(/^snap-[0-9a-f]{8}$/);
		expect(details.path && existsSync(details.path)).toBe(true);
		expect(details.inputs?.map((i) => i.id)).toEqual(["wf-a", "wf-b", "wf-c"]);

		// Zero new git branches created, root HEAD untouched, combined files exist on disk.
		expect(listBranches(dir)).toEqual(branchesBefore);
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(rootHeadBefore);
		expect(readFileSync(join(details.path!, "a.txt"), "utf8")).toBe("from-A\n");
		expect(readFileSync(join(details.path!, "b.txt"), "utf8")).toBe("from-B\n");
		expect(readFileSync(join(details.path!, "c.txt"), "utf8")).toBe("from-C\n");

		// worktree list tags [integration snapshot] and worktree show reports provenance + exact match.
		const listed = await wtTool.execute("list-1", { action: "list" }, undefined, undefined, fakeCtx());
		const listText = (listed.content[0] as { text: string }).text;
		expect(listText).toContain(`${details.snapshotId!} [integration snapshot]`);
		expect(listText).toContain("(detached)");

		const shown = await wtTool.execute(
			"show-1",
			{ action: "show", id: details.snapshotId!, detail: "summary" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(shown.isError).toBeFalsy();
		const showText = (shown.content[0] as { text: string }).text;
		expect(showText).toContain("[integration snapshot]");
		expect(showText).toContain("Freshness: exact match");

		// Snapshot alone must never trigger bossActiveWorktreeEditGuard.
		const onlySnaps = rt.worktreeList().filter((wt) => isSnapshotWorktree(wt));
		expect(onlySnaps).toHaveLength(1);
		const guardResult = bossActiveWorktreeEditGuard(
			{ toolName: "write", input: { path: join(dir, "base.txt") } },
			{ cwd: dir, activeWorktrees: onlySnaps.filter((wt) => !isSnapshotWorktree(wt)) },
		);
		expect(guardResult).toBeUndefined();

		// Merge and sync hard-refuse snap-*.
		const mergeRes = await wtTool.execute(
			"merge-snap",
			{ action: "merge", id: details.snapshotId! },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(mergeRes.isError).toBe(true);
		expect((mergeRes.content[0] as { text: string }).text).toMatch(/integration snapshot/i);

		const syncRes = await wtTool.execute(
			"sync-snap",
			{ action: "sync", id: details.snapshotId! },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(syncRes.isError).toBe(true);
		expect((syncRes.content[0] as { text: string }).text).toMatch(/integration snapshot/i);

		// Drop succeeds without force: true.
		const dropRes = await wtTool.execute(
			"drop-snap",
			{ action: "drop", id: details.snapshotId! },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(dropRes.isError).toBeFalsy();
		expect(existsSync(details.path!)).toBe(false);
		expect(rt.worktreeOf(details.snapshotId!)).toBeUndefined();
	});

	it("fails closed on conflicts without materializing any directory or worktree record", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		const wtB = createWorktree({ root: dir, taskId: "wf-conflict", owner: "alice" });

		writeFileSync(join(wtA.path, "shared.txt"), ["line-1", "conflict-A", "line-3", "line-4", "line-5", ""].join("\n"));
		git(wtA.path, ["add", "."]);
		git(wtA.path, ["commit", "-m", "wf-a conflict"]);

		writeFileSync(join(wtB.path, "shared.txt"), ["line-1", "conflict-B", "line-3", "line-4", "line-5", ""].join("\n"));
		git(wtB.path, ["add", "."]);
		git(wtB.path, ["commit", "-m", "wf-b conflict"]);

		const rt = createRuntime(dir);
		const wtTool = createWorktreeTool(() => rt);
		const res = await wtTool.execute(
			"snap-conflict",
			{ action: "snapshot", ids: ["wf-a", "wf-conflict"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(res.isError).toBe(true);
		const details = res.details as { ok: boolean; verdict?: string; snapshotId?: string; heldBack?: string[] };
		expect(details.ok).toBe(false);
		expect(details.verdict).toBe("conflict");
		expect(details.snapshotId).toBeUndefined();
		expect(details.heldBack).toContain("wf-conflict");
		expect((res.content[0] as { text: string }).text).toContain("shared.txt");
		expect(rt.worktreeList().filter((wt) => isSnapshotWorktree(wt))).toHaveLength(0);
	});

	it("runs bg_task({ snapshotId }) isolated from root merges and reports objective freshness/drift on completion", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		const wtB = createWorktree({ root: dir, taskId: "wf-b", owner: "alice" });

		writeFileSync(join(wtA.path, "a.txt"), "alpha\n");
		git(wtA.path, ["add", "."]);
		git(wtA.path, ["commit", "-m", "wf-a"]);

		writeFileSync(join(wtB.path, "b.txt"), "beta\n");
		git(wtB.path, ["add", "."]);
		git(wtB.path, ["commit", "-m", "wf-b"]);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const wtTool = createWorktreeTool(() => rt);
		const bgTool = createBgTaskTool(() => rt);

		const snapRes = await wtTool.execute(
			"snap-bg",
			{ action: "snapshot", ids: ["wf-a", "wf-b"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		const snapId = (snapRes.details as { snapshotId: string }).snapshotId;

		// Reject mixing snapshotId with a different wfId.
		const mixed = await bgTool.execute(
			"bg-mixed",
			{ action: "start", snapshotId: snapId, wfId: "wf-a", command: "true" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(mixed.isError).toBe(true);

		// Run 1: exact match when base and inputs stay unchanged.
		const bg1 = await bgTool.execute(
			"bg-1",
			{
				action: "start",
				snapshotId: snapId,
				command: "test \"$(cat a.txt)\" = alpha && test \"$(cat b.txt)\" = beta",
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(bg1.isError).toBeFalsy();
		const bg1Id = (bg1.details as { id: string }).id;
		await waitFor(() => bossMessages.some((m) => m.includes(bg1Id)));
		const msg1 = bossMessages.find((m) => m.includes(bg1Id))!;
		expect(msg1).toContain(`[Snapshot ${snapId}] exact match`);

		// Run 2: root advances AND marks root mutated mid-run -> snapshot bg_task must NOT be tainted,
		// and completion reports objective base/input drift.
		const bg2 = await bgTool.execute(
			"bg-2",
			{
				action: "start",
				wfId: snapId, // alias works seamlessly
				command: "sleep 0.35 && test -f a.txt && test -f b.txt",
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(bg2.isError).toBeFalsy();
		const bg2Id = (bg2.details as { id: string }).id;

		// Simulate a concurrent merge into root master while bg-2 runs inside snap-*.
		writeFileSync(join(dir, "other.txt"), "root-advanced\n");
		git(dir, ["add", "other.txt"]);
		git(dir, ["commit", "-m", "concurrent root commit"]);
		const taintedCount = rt.bgTasks.markDirectoryMutated(dir, "merge wf-other");
		expect(taintedCount).toBe(0);

		// Also advance wf-b so input drift is reported too.
		writeFileSync(join(wtB.path, "b.txt"), "beta-v2\n");
		git(wtB.path, ["add", "b.txt"]);
		git(wtB.path, ["commit", "-m", "wf-b v2"]);

		await waitFor(() => bossMessages.some((m) => m.includes(bg2Id)));
		const msg2 = bossMessages.find((m) => m.includes(bg2Id))!;
		expect(msg2).not.toContain("tainted");
		expect(msg2).toContain(`[Snapshot ${snapId}] drifted`);
		expect(msg2).toContain("base master moved (+1 commit)");
		expect(msg2).toContain("wf-b");

		const snapRec = rt.worktreeOf(snapId)!;
		const drift = inspectSnapshotDrift(snapRec, (id) => rt.worktreeOf(id));
		expect(drift.exact).toBe(false);
		expect(drift.baseAheadCommits).toBe(1);
		expect(drift.driftedInputs.some((d) => d.startsWith("wf-b"))).toBe(true);
	});

	it("enforces per-owner cap of 3 with oldest-idle eviction and protects snapshots running a bg_task from drop/prune/eviction", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		writeFileSync(join(wtA.path, "a.txt"), "v1\n");
		git(wtA.path, ["add", "."]);
		git(wtA.path, ["commit", "-m", "wf-a"]);

		const rt = createRuntime(dir);
		const wtTool = createWorktreeTool(() => rt);
		const bgTool = createBgTaskTool(() => rt);

		// Create 3 snapshots sequentially with slightly distinct timestamps.
		const s1 = (
			await wtTool.execute("s1", { action: "snapshot", id: "wf-a" }, undefined, undefined, fakeCtx())
		).details as { snapshotId: string };
		await new Promise((r) => setTimeout(r, 15));
		const s2 = (
			await wtTool.execute("s2", { action: "snapshot", id: "wf-a" }, undefined, undefined, fakeCtx())
		).details as { snapshotId: string };
		await new Promise((r) => setTimeout(r, 15));
		const s3 = (
			await wtTool.execute("s3", { action: "snapshot", id: "wf-a" }, undefined, undefined, fakeCtx())
		).details as { snapshotId: string };

		// Occupy s1 (the oldest!) with a running bg_task.
		const bgRun = await bgTool.execute(
			"bg-hold-s1",
			{ action: "start", snapshotId: s1.snapshotId, command: "node -e \"setTimeout(() => {}, 30000)\"" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(bgRun.isError).toBeFalsy();
		const bgHoldId = (bgRun.details as { id: string }).id;

		// Drop s1 while busy must be refused.
		const dropBusy = await wtTool.execute(
			"drop-busy",
			{ action: "drop", id: s1.snapshotId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(dropBusy.isError).toBe(true);
		expect((dropBusy.content[0] as { text: string }).text).toMatch(/bg_task/i);

		// Creating a 4th snapshot must skip busy s1 and evict s2 (oldest idle)!
		const s4Res = await wtTool.execute("s4", { action: "snapshot", id: "wf-a" }, undefined, undefined, fakeCtx());
		expect(s4Res.isError).toBeFalsy();
		const s4 = s4Res.details as { snapshotId: string; evictedSnapshotId?: string };
		expect(s4.evictedSnapshotId).toBe(s2.snapshotId);
		expect(rt.worktreeOf(s1.snapshotId)).toBeDefined();
		expect(rt.worktreeOf(s2.snapshotId)).toBeUndefined();
		expect(rt.worktreeOf(s3.snapshotId)).toBeDefined();
		expect(rt.worktreeOf(s4.snapshotId)).toBeDefined();

		// Prune must keep busy s1 and reclaim idle s3 and s4.
		const pruneBusy = await wtTool.execute("prune-1", { action: "prune" }, undefined, undefined, fakeCtx());
		expect(pruneBusy.isError).toBeFalsy();
		const pruned1 = (pruneBusy.details as { prunedIds: string[] }).prunedIds;
		expect(pruned1).toContain(s3.snapshotId);
		expect(pruned1).toContain(s4.snapshotId);
		expect(pruned1).not.toContain(s1.snapshotId);
		expect(rt.worktreeOf(s1.snapshotId)).toBeDefined();

		// Cancel bg_task on s1, then prune reclaims s1 too.
		const cancelled = await bgTool.execute("bg-cancel", { action: "cancel", id: bgHoldId }, undefined, undefined, fakeCtx());
		expect(cancelled.isError).toBeFalsy();
		const pruneAfter = await wtTool.execute("prune-2", { action: "prune" }, undefined, undefined, fakeCtx());
		expect((pruneAfter.details as { prunedIds: string[] }).prunedIds).toContain(s1.snapshotId);
		expect(rt.worktreeList().filter((wt) => isSnapshotWorktree(wt))).toHaveLength(0);
	});

	it("supports manager-scoped integration snapshots against department branch and isolates Boss worktrees/snapshots", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", role: "manager", department: "eng" },
			{ name: "w1", role: "worker", department: "eng" },
			{ name: "boss_w", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const deptInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
		expect(deptInit.ok).toBe(true);
		const deptWt = deptInit.ok ? deptInit.record : undefined;
		expect(deptWt).toBeDefined();

		// Two subordinate worktrees branched off dept-eng, plus one Boss-level worktree off master.
		const wfEng1 = createWorktree({
			root: dir,
			taskId: "wf-eng-1",
			owner: "w1",
			department: "eng",
			assigner: "m1",
			baseDir: deptWt!.path,
		});
		const wfEng2 = createWorktree({
			root: dir,
			taskId: "wf-eng-2",
			owner: "w1",
			department: "eng",
			assigner: "m1",
			baseDir: deptWt!.path,
		});
		const wfBoss = createWorktree({ root: dir, taskId: "wf-boss", owner: "boss_w" });

		writeFileSync(join(wfEng1.path, "eng1.txt"), "eng-one\n");
		git(wfEng1.path, ["add", "."]);
		git(wfEng1.path, ["commit", "-m", "wf-eng-1"]);

		writeFileSync(join(wfEng2.path, "eng2.txt"), "eng-two\n");
		git(wfEng2.path, ["add", "."]);
		git(wfEng2.path, ["commit", "-m", "wf-eng-2"]);

		writeFileSync(join(wfBoss.path, "boss.txt"), "boss-only\n");
		git(wfBoss.path, ["add", "."]);
		git(wfBoss.path, ["commit", "-m", "wf-boss"]);

		const host = (rt as unknown as { host: Parameters<typeof executeMemberWorktree>[0] }).host;
		const actor = { name: "m1", generation: 1 };

		// Manager cannot snapshot Boss's worktree.
		const forbidden = await executeMemberWorktree(host, actor, {
			kind: "worktree",
			requestId: "req-forbid",
			generation: 1,
			action: "snapshot",
			taskIds: ["wf-boss"],
		});
		expect(forbidden.ok).toBe(false);

		// Manager snapshots its department's wf-eng-1 + wf-eng-2 against dept-eng.
		const mgrSnap = await executeMemberWorktree(host, actor, {
			kind: "worktree",
			requestId: "req-mgr-snap",
			generation: 1,
			action: "snapshot",
			taskIds: ["wf-eng-1", "wf-eng-2"],
		});
		expect(mgrSnap.ok).toBe(true);
		const snapDetails = mgrSnap.details as { snapshotId: string; path: string; baseBranch: string };
		expect(snapDetails.snapshotId).toMatch(/^snap-[0-9a-f]{8}$/);
		expect(snapDetails.baseBranch).toBe(deptWt!.branch);
		expect(readFileSync(join(snapDetails.path, "eng1.txt"), "utf8")).toBe("eng-one\n");
		expect(readFileSync(join(snapDetails.path, "eng2.txt"), "utf8")).toBe("eng-two\n");

		// Manager can run bg_task on its own snapshot, but NOT on a Boss snapshot.
		const bossSnap = rt.createIntegrationSnapshot(["wf-boss"], { owner: "boss" });
		expect(bossSnap.ok).toBe(true);
		const bossSnapId = bossSnap.record!.taskId;

		const crossBg = rt.runBgTask("m1", { action: "start", snapshotId: bossSnapId, command: "true" }, 1);
		expect(crossBg.ok).toBe(false);
		expect(crossBg.text).toMatch(/outside your department/i);

		const ownBg = rt.runBgTask(
			"m1",
			{ action: "start", snapshotId: snapDetails.snapshotId, command: "test -f eng1.txt && test -f eng2.txt" },
			1,
		);
		expect(ownBg.ok).toBe(true);
		await waitFor(() => rt.bgTasks.runningIdsOf("m1").length === 0);

		// Manager can list, show, and drop its own snapshot cleanly.
		const mgrList = await executeMemberWorktree(host, actor, {
			kind: "worktree",
			requestId: "req-list",
			generation: 1,
			action: "list",
		});
		expect(mgrList.ok).toBe(true);
		expect(mgrList.text).toContain(`${snapDetails.snapshotId} [integration snapshot]`);
		expect(mgrList.text).not.toContain(bossSnapId);

		const mgrShow = await executeMemberWorktree(host, actor, {
			kind: "worktree",
			requestId: "req-show",
			generation: 1,
			action: "show",
			taskId: snapDetails.snapshotId,
			detail: "summary",
		});
		expect(mgrShow.ok).toBe(true);
		expect(mgrShow.text).toContain("Freshness: exact match");

		const mgrDrop = await executeMemberWorktree(host, actor, {
			kind: "worktree",
			requestId: "req-drop",
			generation: 1,
			action: "drop",
			taskId: snapDetails.snapshotId,
		});
		expect(mgrDrop.ok).toBe(true);
		expect(rt.worktreeOf(snapDetails.snapshotId)).toBeUndefined();
		// Boss snapshot remains untouched by manager.
		expect(rt.worktreeOf(bossSnapId)).toBeDefined();
	});

	it("detects base rewind (behind), divergence, failed input probes, missing metadata, and linear subject HEAD drift without falsely claiming exact match", () => {
		const dir = initRepo();
		// Add a second commit on master so we can rewind master backwards to HEAD~1!
		writeFileSync(join(dir, "base2.txt"), "second base commit\n");
		git(dir, ["add", "base2.txt"]);
		git(dir, ["commit", "-m", "base-2"]);
		const base2Commit = git(dir, ["rev-parse", "HEAD"]);

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		writeFileSync(join(wtA.path, "a.txt"), "alpha\n");
		git(wtA.path, ["add", "a.txt"]);
		git(wtA.path, ["commit", "-m", "wf-a"]);

		const rt = createRuntime(dir);
		const snap = rt.createIntegrationSnapshot(["wf-a"], { owner: "boss" });
		expect(snap.ok).toBe(true);
		const snapRec = snap.record!;

		// 1) Initial exact match
		const exactDrift = inspectSnapshotDrift(snapRec, (id) => rt.worktreeOf(id));
		expect(exactDrift.exact).toBe(true);
		expect(exactDrift.baseMatches).toBe(true);
		expect(exactDrift.baseState).toBe("same");
		expect(exactDrift.baseAheadCommits).toBe(0);
		expect(exactDrift.baseBehindCommits).toBe(0);
		expect(exactDrift.currentBaseCommit).toBe(base2Commit);
		expect(exactDrift.unknownProbes).toEqual([]);

		// 2) Rewind base branch backwards (git reset --hard HEAD~1):
		// `rev-list --count A..B` is 0, yet base OID changed -> MUST NOT be exact!
		git(dir, ["reset", "--hard", "HEAD~1"]);
		const rewoundCommit = git(dir, ["rev-parse", "HEAD"]);
		expect(rewoundCommit).not.toBe(base2Commit);

		const behindDrift = inspectSnapshotDrift(snapRec, (id) => rt.worktreeOf(id));
		expect(behindDrift.exact).toBe(false);
		expect(behindDrift.baseMatches).toBe(false);
		expect(behindDrift.baseState).toBe("behind");
		expect(behindDrift.baseAheadCommits).toBe(0);
		expect(behindDrift.baseBehindCommits).toBe(1);
		expect(behindDrift.currentBaseCommit).toBe(rewoundCommit);
		expect(behindDrift.summary).toContain("drifted");
		expect(behindDrift.summary).toContain("rewound (-1 commit");

		// 3) Add a new commit from HEAD~1 -> base diverged (+1/-1)
		writeFileSync(join(dir, "diverged.txt"), "diverged\n");
		git(dir, ["add", "diverged.txt"]);
		git(dir, ["commit", "-m", "diverged"]);
		const divergedDrift = inspectSnapshotDrift(snapRec, (id) => rt.worktreeOf(id));
		expect(divergedDrift.exact).toBe(false);
		expect(divergedDrift.baseMatches).toBe(false);
		expect(divergedDrift.baseState).toBe("diverged");
		expect(divergedDrift.baseAheadCommits).toBe(1);
		expect(divergedDrift.baseBehindCommits).toBe(1);
		expect(divergedDrift.summary).toContain("diverged (+1/-1");

		// Restore master to base2Commit for subsequent probe tests
		git(dir, ["reset", "--hard", base2Commit]);

		// 4) Failed input probes (non-git directory -> headCommitOf undefined & dirtyProjectFiles fails) MUST fail closed!
		const notGitDir = mkdtempSync(join(tmpdir(), "steward-not-git-"));
		tempDirs.push(notGitDir);
		const probeFailDrift = inspectSnapshotDrift(snapRec, (id) =>
			id === "wf-a" ? { ...wtA, path: notGitDir } : undefined,
		);
		expect(probeFailDrift.exact).toBe(false);
		expect(probeFailDrift.unknownProbes.some((p) => p.includes("head commit unknown"))).toBe(true);
		expect(probeFailDrift.unknownProbes.some((p) => p.includes("working tree status unknown"))).toBe(true);
		expect(probeFailDrift.summary).toMatch(/^unknown \(/);

		// 5) Missing baseCommit or snapshotMeta MUST fail closed (never exact)
		const missingBaseDrift = inspectSnapshotDrift({ ...snapRec, baseCommit: undefined }, (id) => rt.worktreeOf(id));
		expect(missingBaseDrift.exact).toBe(false);
		expect(missingBaseDrift.baseMatches).toBe(false);
		expect(missingBaseDrift.baseState).toBe("unknown");
		expect(missingBaseDrift.unknownProbes.length).toBeGreaterThan(0);

		const missingMetaDrift = inspectSnapshotDrift({ ...snapRec, snapshotMeta: undefined }, (id) => rt.worktreeOf(id));
		expect(missingMetaDrift.exact).toBe(false);
		expect(missingMetaDrift.unknownProbes).toContain("snapshot metadata missing");

		// 6) Linear mode snapshot detects department worktree HEAD movement even when working tree is clean
		const deptHead1 = git(wtA.path, ["rev-parse", "HEAD"]);
		const linearSnap = {
			...snapRec,
			snapshotMeta: {
				treeSha: snapRec.snapshotMeta!.treeSha,
				mode: "linear" as const,
				inputs: snapRec.snapshotMeta!.inputs,
				subjectId: "dept-eng",
				subjectCommit: deptHead1,
			},
		};
		expect(inspectSnapshotDrift(linearSnap, (id) => (id === "dept-eng" ? wtA : undefined)).exact).toBe(true);

		writeFileSync(join(wtA.path, "a2.txt"), "new clean commit on dept\n");
		git(wtA.path, ["add", "a2.txt"]);
		git(wtA.path, ["commit", "-m", "dept commit 2"]);
		const linearMoved = inspectSnapshotDrift(linearSnap, (id) => (id === "dept-eng" ? wtA : undefined));
		expect(linearMoved.exact).toBe(false);
		expect(linearMoved.driftedInputs.some((d) => d.startsWith("dept-eng"))).toBe(true);
	});
});
