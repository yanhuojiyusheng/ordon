import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { bossActiveWorktreeEditGuard } from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";
import { createDepartment } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createBgTaskTool } from "../../src/tools/boss/bg-task.js";
import { createFinishWfTool } from "../../src/tools/boss/finish-wf.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import { captureBgGitSnapshot } from "../../src/workflow/bg-tasks.js";
import { linearMergeDepartmentUnits } from "../../src/workflow/dept-delivery-units.js";
import { executeMemberWorktree } from "../../src/workflow/delivery/member-rpc.js";
import { readWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskVerification } from "../../src/workflow/verification-store.js";
import {
	createWorktree,
	headTreeOf,
	inspectSnapshotDrift,
	isSnapshotWorktree,
} from "../../src/workflow/worktree.js";
import { freshTemplateRepo } from "../helpers/fixture.ts";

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
	return freshTemplateRepo("integration-snapshot", {
		branch: "master",
		files: {
			"base.txt": "base-v1\n",
			"shared.txt": ["line-1", "line-2", "line-3", "line-4", "line-5", ""].join("\n"),
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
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

describe("snapshot verification provenance and finish_wf [CONTENT IDENTITY]", () => {
	function stubPoolForWorkflows(rt: StewardRuntime) {
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.abort = async (member: string) => {
			const g = gates.get(member);
			if (g) {
				gates.delete(member);
				g({ status: "failed", text: "aborted" });
			}
		};
		rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				const onAbort = () => gate({ status: "failed", text: "aborted" });
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
		};
		const deliver = (member: string, taskId: string, summary: string, beforeDeliver?: () => void) => {
			beforeDeliver?.();
			const sender = rt.reload().members[member]!;
			const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
			const out = (
				rt as unknown as {
					delivery: {
						deliverDeliverable: (
							s: typeof sender,
							ev: {
								kind: "deliver";
								generation: number;
								taskId: string;
								expectedVersion?: number;
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
			});
			const g = gates.get(member);
			if (g) {
				gates.delete(member);
				g({ status: "done", text: summary });
			}
			return out;
		};
		return { gates, deliver };
	}

	async function createDeliveredWorkflow(
		rt: StewardRuntime,
		deliver: (member: string, taskId: string, summary: string, beforeDeliver?: () => void) => { ok: boolean },
		actor: string,
		target: string,
		fileName: string,
		fileContent: string,
	): Promise<string> {
		const created = await rt.createWf(actor, {
			target,
			goal: `Add ${fileName}`,
			writeScope: [fileName],
			isolate: true,
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(rt.paths).workflows[wfId]!;
		await waitFor(() => Boolean(wf()?.nodes.step?.taskId && rt.worktreeOf(wfId)));
		const wt = rt.worktreeOf(wfId)!;
		const taskId = wf().nodes.step!.taskId!;
		const res = deliver(target, taskId, `Implemented ${fileName}`, () => {
			writeFileSync(join(wt.path, fileName), fileContent, "utf8");
		});
		expect(res.ok).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement");
		return wfId;
	}

	it("persists snapshot bg_task verification and emits [CONTENT IDENTITY] match=yes on batch finish_wf even after snapshot drop", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
			{ name: "w3", codename: "Cy", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const { deliver } = stubPoolForWorkflows(rt);
		rt.start();

		const wfA = await createDeliveredWorkflow(rt, deliver, "boss", "w1", "a.txt", "from-A\n");
		const wfB = await createDeliveredWorkflow(rt, deliver, "boss", "w2", "b.txt", "from-B\n");
		const wfC = await createDeliveredWorkflow(rt, deliver, "boss", "w3", "c.txt", "from-C\n");

		const wtTool = createWorktreeTool(() => rt);
		const snapRes = await wtTool.execute(
			"snap-batch",
			{ action: "snapshot", ids: [wfA, wfB, wfC] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(snapRes.isError).toBeFalsy();
		const snapDetails = snapRes.details as { snapshotId?: string; treeSha?: string };
		const snapId = snapDetails.snapshotId!;
		const verifiedTree = snapDetails.treeSha!;
		expect(snapId).toMatch(/^snap-/);
		expect(verifiedTree).toMatch(/^[0-9a-f]{40}$/);

		const bgTool = createBgTaskTool(() => rt);
		const bgRes = await bgTool.execute(
			"bg-snap-pass",
			{
				action: "start",
				snapshotId: snapId,
				command: 'node -e "const fs = require(\'fs\'); if (!fs.existsSync(\'a.txt\') || !fs.existsSync(\'b.txt\') || !fs.existsSync(\'c.txt\')) throw new Error(\'missing\')"',
				label: "verify-abc",
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(bgRes.isError).toBeFalsy();
		const bgPassId = (bgRes.details as { id: string }).id;
		await waitFor(() => bossMessages.some((m) => m.includes(bgPassId)));

		// Snapshot verification ledger persists the passing run + snapshot metadata with clean git_tree scope.
		const ledger = readTaskVerification(paths, snapId);
		expect(ledger.entries.length).toBe(1);
		expect(ledger.entries[0]!.ok).toBe(true);
		expect(ledger.entries[0]!.verificationScope).toBe("git_tree");
		expect(ledger.snapshot?.treeSha).toBe(verifiedTree);
		expect(ledger.snapshot?.inputs.map((i) => i.id)).toEqual([wfA, wfB, wfC]);

		// Drop the disposable snapshot BEFORE landing — provenance must still correlate at finish_wf!
		const dropRes = await wtTool.execute("drop-snap", { action: "drop", id: snapId }, undefined, undefined, fakeCtx());
		expect(dropRes.isError).toBeFalsy();
		expect(rt.worktreeOf(snapId)).toBeUndefined();

		const finishTool = createFinishWfTool(() => rt);
		const finRes = await finishTool.execute(
			"fin-batch",
			{
				items: [
					{ wfId: wfA, merge: true },
					{ wfId: wfB, merge: true },
					{ wfId: wfC, merge: true },
				],
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(finRes.isError).toBeFalsy();
		const landedTree = headTreeOf(dir);
		expect(landedTree).toBe(verifiedTree);

		const text = finRes.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
		expect(text).toContain("[CONTENT IDENTITY]");
		expect(text).toContain(`Snapshot:          ${snapId}`);
		expect(text).toContain(`Snapshot tree:     ${verifiedTree}`);
		expect(text).toContain(`Landed tree:       ${landedTree}`);
		expect(text).toContain("Content match:     yes");
		expect(text).toContain("Verification:      1 passed · 0 failed");
		expect(text).toContain("  PASS  ");
		expect(finRes.details?.contentIdentity?.snapshotId).toBe(snapId);
		expect(finRes.details?.contentIdentity?.verificationStatus).toBe("passed");
		expect(finRes.details?.contentIdentity?.verification.passed).toBe(1);
		expect(finRes.details?.contentIdentity?.verification.failed).toBe(0);
		expect(finRes.details?.contentIdentity?.contentMatch).toBe("yes");
		expect(finRes.details?.contentIdentity?.contentMatches).toBe(true);
	});

	it("reports match=no on partial sequential landing, match=yes once the final workflow lands, and match=no when base drifted", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
			{ name: "w3", codename: "Cy", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const { deliver } = stubPoolForWorkflows(rt);
		rt.start();

		const wf1 = await createDeliveredWorkflow(rt, deliver, "boss", "w1", "one.txt", "one\n");
		const wf2 = await createDeliveredWorkflow(rt, deliver, "boss", "w2", "two.txt", "two\n");

		const snap = rt.createIntegrationSnapshot([wf1, wf2], { owner: "boss" });
		expect(snap.ok, snap.message).toBe(true);
		const snapId = snap.record!.taskId;
		const snapTree = snap.record!.snapshotMeta!.treeSha;

		const bg = rt.runBgTask("boss", { snapshotId: snapId, command: 'node -e "console.log(\'seq-ok\')"', label: "seq-check" });
		expect(bg.ok).toBe(true);
		await waitFor(() => bossMessages.some((m) => m.includes(bg.task!.id)));

		// Landing only wf1 produces a tree different from the verified (wf1 + wf2) snapshot -> Content match: no.
		const fin1 = await rt.finishWf("boss", { wfId: wf1, merge: true });
		expect(fin1.ok, fin1.message).toBe(true);
		expect(fin1.contentIdentity?.snapshotId).toBe(snapId);
		expect(fin1.contentIdentity?.contentMatch).toBe("no");
		expect(fin1.message).toContain("Content match:     no");

		// Landing wf2 completes the exact verified combination -> Content match: yes.
		const fin2 = await rt.finishWf("boss", { wfId: wf2, merge: true });
		expect(fin2.ok, fin2.message).toBe(true);
		expect(fin2.contentIdentity?.snapshotId).toBe(snapId);
		expect(fin2.contentIdentity?.verifiedTree).toBe(snapTree);
		expect(fin2.contentIdentity?.landedTree).toBe(snapTree);
		expect(fin2.contentIdentity?.contentMatch).toBe("yes");
		expect(fin2.message).toContain("Content match:     yes");

		// Base drift case: verify snapshot for wf3, then land an extra commit on master before finish_wf -> match: no.
		const wf3 = await createDeliveredWorkflow(rt, deliver, "boss", "w3", "three.txt", "three\n");
		const snap3 = rt.createIntegrationSnapshot([wf3], { owner: "boss" });
		expect(snap3.ok, snap3.message).toBe(true);
		const snap3Id = snap3.record!.taskId;
		const bg3 = rt.runBgTask("boss", { snapshotId: snap3Id, command: 'node -e "console.log(\'drift-ok\')"', label: "drift-check" });
		expect(bg3.ok).toBe(true);
		await waitFor(() => bossMessages.some((m) => m.includes(bg3.task!.id)));

		writeFileSync(join(dir, "extra-on-master.txt"), "drift\n");
		git(dir, ["add", "extra-on-master.txt"]);
		git(dir, ["commit", "-m", "unrelated master commit"]);

		const fin3 = await rt.finishWf("boss", { wfId: wf3, merge: true });
		expect(fin3.ok, fin3.message).toBe(true);
		expect(fin3.contentIdentity?.snapshotId).toBe(snap3Id);
		expect(fin3.contentIdentity?.verificationStatus).toBe("passed");
		expect(fin3.contentIdentity?.contentMatch).toBe("no");
		expect(fin3.message).toContain("Content match:     no");
	});

	it("never mislabels failed or unverified snapshots as Verified snapshot, and emits zero noise when no snapshot was used", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
			{ name: "w3", codename: "Cy", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const { deliver } = stubPoolForWorkflows(rt);
		rt.start();

		// A) Workflow with NO snapshot -> no [CONTENT IDENTITY] block at all.
		const wfPlain = await createDeliveredWorkflow(rt, deliver, "boss", "w1", "plain.txt", "plain\n");
		const finPlain = await rt.finishWf("boss", { wfId: wfPlain, merge: true });
		expect(finPlain.ok, finPlain.message).toBe(true);
		expect(finPlain.contentIdentity).toBeUndefined();
		expect(finPlain.message).not.toContain("[CONTENT IDENTITY]");

		// B) Snapshot with FAILING bg_task -> reported honestly as failed, never "Verified snapshot".
		const wfFail = await createDeliveredWorkflow(rt, deliver, "boss", "w2", "fail-snap.txt", "fail\n");
		const snapFail = rt.createIntegrationSnapshot([wfFail], { owner: "boss" });
		expect(snapFail.ok, snapFail.message).toBe(true);
		const snapFailId = snapFail.record!.taskId;
		const bgFail = rt.runBgTask("boss", { snapshotId: snapFailId, command: 'node -e "throw new Error(\'boom\')"', label: "snap-fail-run" });
		expect(bgFail.ok).toBe(true);
		await waitFor(() => bossMessages.some((m) => m.includes(bgFail.task!.id)));

		const finFail = await rt.finishWf("boss", { wfId: wfFail, merge: true });
		expect(finFail.ok, finFail.message).toBe(true);
		expect(finFail.contentIdentity?.snapshotId).toBe(snapFailId);
		expect(finFail.contentIdentity?.verificationStatus).toBe("failed");
		expect(finFail.contentIdentity?.verification.passed).toBe(0);
		expect(finFail.contentIdentity?.verification.failed).toBe(1);
		expect(finFail.contentIdentity?.contentMatch).toBe("yes");
		expect(finFail.message).toContain("[CONTENT IDENTITY]");
		expect(finFail.message).toContain(`Snapshot:          ${snapFailId}`);
		expect(finFail.message).toContain("Verification:      0 passed · 1 failed");
		expect(finFail.message).toContain("  FAIL  ");
		expect(finFail.message).not.toContain("Verified snapshot:");

		// C) Unverified snapshot (created, no bg_task run) -> reported as unverified, never "Verified snapshot".
		const wfUnver = await createDeliveredWorkflow(rt, deliver, "boss", "w3", "unver.txt", "unver\n");
		const snapUnver = rt.createIntegrationSnapshot([wfUnver], { owner: "boss" });
		expect(snapUnver.ok, snapUnver.message).toBe(true);
		const snapUnverId = snapUnver.record!.taskId;

		const finUnver = await rt.finishWf("boss", { wfId: wfUnver, merge: true });
		expect(finUnver.ok, finUnver.message).toBe(true);
		expect(finUnver.contentIdentity?.snapshotId).toBe(snapUnverId);
		expect(finUnver.contentIdentity?.verificationStatus).toBe("unverified");
		expect(finUnver.contentIdentity?.verification.passed).toBe(0);
		expect(finUnver.contentIdentity?.verification.failed).toBe(0);
		expect(finUnver.contentIdentity?.contentMatch).toBe("yes");
		expect(finUnver.message).toContain("Verification:      none recorded on clean Git tree");
		expect(finUnver.message).not.toContain("Verified snapshot:");
	});

	it("correlates department-branch snapshots when a manager lands department workflows via finish_wf", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Bo", role: "worker", department: "eng" },
		]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const { deliver } = stubPoolForWorkflows(rt);
		rt.start();

		const deptInit = rt.ensureDepartmentWorktree("eng");
		expect(deptInit.ok, deptInit.message).toBe(true);
		const deptWt = rt.departmentWorktreeOf("eng")!;

		const wf1 = await createDeliveredWorkflow(rt, deliver, "m1", "w1", "dept-a.txt", "dept-A\n");
		const wf2 = await createDeliveredWorkflow(rt, deliver, "m1", "w2", "dept-b.txt", "dept-B\n");

		const snap = rt.createIntegrationSnapshot([wf1, wf2], { owner: "m1", department: "eng", targetDir: deptWt.path });
		expect(snap.ok, snap.message).toBe(true);
		const snapId = snap.record!.taskId;
		const snapTree = snap.record!.snapshotMeta!.treeSha;

		const bg = rt.runBgTask("m1", { snapshotId: snapId, command: 'node -e "console.log(\'dept-ok\')"', label: "dept-snap-ok" });
		expect(bg.ok, bg.text).toBe(true);
		await waitFor(() => readTaskVerification(paths, snapId).entries.some((e) => e.ok));

		const fin = await rt.finishWf("m1", {
			items: [
				{ wfId: wf1, merge: true },
				{ wfId: wf2, merge: true },
			],
		});
		expect(fin.ok, fin.message).toBe(true);
		const deptLandedTree = headTreeOf(deptWt.path);
		expect(deptLandedTree).toBe(snapTree);
		expect(fin.contentIdentity?.snapshotId).toBe(snapId);
		expect(fin.contentIdentity?.verificationStatus).toBe("passed");
		expect(fin.contentIdentity?.contentMatch).toBe("yes");
		expect(fin.message).toContain("[CONTENT IDENTITY]");
		expect(fin.message).toContain("Content match:     yes");
	});

	it("never attributes a passing bg_task run on a dirty snapshot working directory to the clean Git tree", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const { deliver } = stubPoolForWorkflows(rt);
		rt.start();

		// Case 1: tracked file modified in snapshot BEFORE bg_task starts (same HEAD, stable fingerprint, same HEAD^{tree}).
		const wfDirty = await createDeliveredWorkflow(rt, deliver, "boss", "w1", "dirty.txt", "clean-committed\n");
		const snapDirty = rt.createIntegrationSnapshot([wfDirty], { owner: "boss" });
		expect(snapDirty.ok, snapDirty.message).toBe(true);
		const snapDirtyRec = snapDirty.record!;
		const snapDirtyId = snapDirtyRec.taskId;

		// Mutate tracked file before bg_task launches -> HEAD^{tree} stays identical, fingerprint stays stable during run!
		writeFileSync(join(snapDirtyRec.path, "dirty.txt"), "uncommitted-override\n", "utf8");

		const bgDirty = rt.runBgTask("boss", {
			snapshotId: snapDirtyId,
			command: 'node -e "console.log(\'dirty-pass\')"',
			label: "dirty-run",
		});
		expect(bgDirty.ok, bgDirty.text).toBe(true);
		await waitFor(() => bossMessages.some((m) => m.includes(bgDirty.task!.id)));
		const dirtyReceipt = bossMessages.find((m) => m.includes(bgDirty.task!.id))!;
		expect(dirtyReceipt).toContain("working-directory verification only");
		expect(dirtyReceipt).toContain("not attributed to clean Git tree");

		const dirtyLedger = readTaskVerification(paths, snapDirtyId);
		expect(dirtyLedger.entries).toHaveLength(1);
		expect(dirtyLedger.entries[0]!.ok).toBe(true);
		expect(dirtyLedger.entries[0]!.verificationScope).toBe("working_dir");

		const finDirty = await rt.finishWf("boss", { wfId: wfDirty, merge: true });
		expect(finDirty.ok, finDirty.message).toBe(true);
		expect(finDirty.contentIdentity?.snapshotId).toBe(snapDirtyId);
		expect(finDirty.contentIdentity?.contentMatch).toBe("yes");
		expect(finDirty.contentIdentity?.verificationStatus).toBe("unverified");
		expect(finDirty.contentIdentity?.verification.passed).toBe(0);
		expect(finDirty.contentIdentity?.verification.failed).toBe(0);
		expect(finDirty.contentIdentity?.verification.checks).toEqual([]);
		expect(finDirty.contentIdentity?.verification.workingDirChecks).toHaveLength(1);
		expect(finDirty.message).toContain("Verification:      none recorded on clean Git tree");
		expect(finDirty.message).toContain("Working-dir only:  1 check ran on dirty/unconfirmed working tree");
		expect(finDirty.message).toContain("[working-dir only]");

		// Case 2: untracked file present in snapshot before bg_task starts -> also working_dir only.
		const wfUntracked = await createDeliveredWorkflow(rt, deliver, "boss", "w2", "clean2.txt", "v1\n");
		const snapUntracked = rt.createIntegrationSnapshot([wfUntracked], { owner: "boss" });
		expect(snapUntracked.ok, snapUntracked.message).toBe(true);
		const snapUntrackedRec = snapUntracked.record!;
		writeFileSync(join(snapUntrackedRec.path, "extra-untracked.tmp"), "generated\n", "utf8");

		const bgUntracked = rt.runBgTask("boss", {
			snapshotId: snapUntrackedRec.taskId,
			command: 'node -e "console.log(\'untracked-pass\')"',
		});
		expect(bgUntracked.ok, bgUntracked.text).toBe(true);
		await waitFor(() => bossMessages.some((m) => m.includes(bgUntracked.task!.id)));
		const untrackedLedger = readTaskVerification(paths, snapUntrackedRec.taskId);
		expect(untrackedLedger.entries).toHaveLength(1);
		expect(untrackedLedger.entries[0]!.verificationScope).toBe("working_dir");

		const finUntracked = await rt.finishWf("boss", { wfId: wfUntracked, merge: true });
		expect(finUntracked.ok, finUntracked.message).toBe(true);
		expect(finUntracked.contentIdentity?.verificationStatus).toBe("unverified");
		expect(finUntracked.contentIdentity?.verification.workingDirChecks).toHaveLength(1);
	});

	it("fails closed on git status probe failure in captureBgGitSnapshot (dirty stays undefined, never false)", () => {
		const dir = initRepo();
		// Corrupt .git/index so `git rev-parse HEAD` succeeds while `git status --porcelain` fails!
		writeFileSync(join(dir, ".git", "index"), "corrupted-index-bytes", "utf8");
		const snap = captureBgGitSnapshot(dir);
		expect(snap.isGit).toBe(true);
		expect(snap.fullCommit).toMatch(/^[0-9a-f]{40}$/);
		expect(snap.dirty).toBeUndefined();
	});

	it("keeps passing and failing checks independent on one snapshot instead of collapsing mixed results to passed", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const { deliver } = stubPoolForWorkflows(rt);
		rt.start();

		const wfMix = await createDeliveredWorkflow(rt, deliver, "boss", "w1", "mix.txt", "mix-v1\n");
		const snapMix = rt.createIntegrationSnapshot([wfMix], { owner: "boss" });
		expect(snapMix.ok, snapMix.message).toBe(true);
		const snapMixId = snapMix.record!.taskId;

		// Run 1: PASS
		const passCmd = 'node -e "console.log(\'typecheck-ok\')"';
		const bgPass = rt.runBgTask("boss", { snapshotId: snapMixId, command: passCmd, label: "typecheck" });
		expect(bgPass.ok, bgPass.text).toBe(true);
		await waitFor(() => bossMessages.some((m) => m.includes(bgPass.task!.id)));

		// Run 2: FAIL on the same clean snapshot
		const failCmd = 'node -e "throw new Error(\'unit-fail\')"';
		const bgFail = rt.runBgTask("boss", { snapshotId: snapMixId, command: failCmd, label: "unit" });
		expect(bgFail.ok, bgFail.text).toBe(true);
		await waitFor(() => bossMessages.some((m) => m.includes(bgFail.task!.id)));

		const fin = await rt.finishWf("boss", { wfId: wfMix, merge: true });
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.contentIdentity?.snapshotId).toBe(snapMixId);
		expect(fin.contentIdentity?.contentMatch).toBe("yes");
		expect(fin.contentIdentity?.contentMatches).toBe(true);
		expect(fin.contentIdentity?.verificationStatus).toBe("partial");
		expect(fin.contentIdentity?.verification.status).toBe("partial");
		expect(fin.contentIdentity?.verification.passed).toBe(1);
		expect(fin.contentIdentity?.verification.failed).toBe(1);
		expect(fin.contentIdentity?.verification.checks.map((c) => ({ command: c.command, ok: c.ok }))).toEqual([
			{ command: passCmd, ok: true },
			{ command: failCmd, ok: false },
		]);
		expect(fin.message).toContain("Content match:     yes");
		expect(fin.message).toContain("Verification:      1 passed · 1 failed");
		expect(fin.message).toContain(`  PASS  ${passCmd}`);
		expect(fin.message).toContain(`  FAIL  ${failCmd}`);
	});

	it("treats a freshly created snapshot of a dirty input as exact via its captured HEAD + tree OID, then drifts on any input content change", () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		// Dirty input: one modified tracked file plus two untracked files.
		writeFileSync(join(wtA.path, "base.txt"), "base-dirty\n");
		writeFileSync(join(wtA.path, "a.txt"), "alpha\n");
		writeFileSync(join(wtA.path, "new-a.txt"), "new-alpha\n");
		const headBefore = git(wtA.path, ["rev-parse", "HEAD"]);

		const rt = createRuntime(dir);
		const snap = rt.createIntegrationSnapshot(["wf-a"], { owner: "boss" });
		expect(snap.ok, snap.message).toBe(true);
		const snapId = snap.record!.taskId;
		const snapRec = rt.worktreeOf(snapId)!;
		// The materialized snapshot contains the dirty content at snapshot time.
		expect(readFileSync(join(snapRec.path, "base.txt"), "utf8")).toBe("base-dirty\n");
		expect(readFileSync(join(snapRec.path, "a.txt"), "utf8")).toBe("alpha\n");
		expect(readFileSync(join(snapRec.path, "new-a.txt"), "utf8")).toBe("new-alpha\n");
		// A dirty input records the git-native identity actually captured: real HEAD + content tree OID (surviving the index whitelist round-trip).
		const recordedInput = snapRec.snapshotMeta?.inputs[0];
		expect(snapRec.snapshotMeta?.inputs.map((i) => i.id)).toEqual(["wf-a"]);
		expect(recordedInput?.head).toBe(headBefore);
		expect(recordedInput?.treeOid).toMatch(/^[0-9a-f]{40,64}$/);

		/** Every drift inspection in this case must leave the repository object store untouched (no new git objects). */
		const listObjects = (): string[] => {
			const out: string[] = [];
			const walk = (current: string, prefix: string): void => {
				for (const entry of readdirSync(current, { withFileTypes: true })) {
					const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
					if (entry.isDirectory()) walk(join(current, entry.name), rel);
					else out.push(rel);
				}
			};
			walk(join(dir, ".git", "objects"), "");
			return out.sort();
		};
		const inspect = (record: typeof snapRec) => {
			const objectsBefore = listObjects();
			const drift = inspectSnapshotDrift(record, (id) => rt.worktreeOf(id));
			expect(
				listObjects(),
				"snapshot drift inspection must be read-only and add no object to the repository object store",
			).toEqual(objectsBefore);
			return drift;
		};

		// 1) Freshly created snapshot already includes HEAD + uncommitted content -> exact, no drift.
		const fresh = inspect(snapRec);
		expect(fresh.exact, fresh.summary).toBe(true);
		expect(fresh.driftedInputs).toEqual([]);
		expect(fresh.unknownProbes).toEqual([]);

		// 2) Editing tracked content in the input worktree drifts; restoring the same content is exact again.
		writeFileSync(join(wtA.path, "base.txt"), "base-dirty-v2\n");
		const trackedEdit = inspect(snapRec);
		expect(trackedEdit.exact).toBe(false);
		expect(trackedEdit.driftedInputs.some((d) => d.startsWith("wf-a (tree "))).toBe(true);
		writeFileSync(join(wtA.path, "base.txt"), "base-dirty\n");
		expect(inspect(snapRec).exact).toBe(true);

		// 3) Editing an originally untracked file drifts too.
		writeFileSync(join(wtA.path, "new-a.txt"), "new-alpha-edited\n");
		const untrackedEdit = inspect(snapRec);
		expect(untrackedEdit.exact).toBe(false);
		expect(untrackedEdit.driftedInputs.some((d) => d.startsWith("wf-a (tree "))).toBe(true);
		writeFileSync(join(wtA.path, "new-a.txt"), "new-alpha\n");

		// 4) Changing only an untracked file's executable bit changes the captured tree OID and drifts; restoring the mode is exact again.
		chmodSync(join(wtA.path, "a.txt"), 0o755);
		const modeEdit = inspect(snapRec);
		expect(modeEdit.exact).toBe(false);
		expect(modeEdit.driftedInputs.some((d) => d.startsWith("wf-a (tree "))).toBe(true);
		chmodSync(join(wtA.path, "a.txt"), 0o644);
		expect(inspect(snapRec).exact).toBe(true);

		// 5) Adding a new uncommitted file drifts; removing it is exact again.
		writeFileSync(join(wtA.path, "extra-untracked.txt"), "extra\n");
		const added = inspect(snapRec);
		expect(added.exact).toBe(false);
		expect(added.driftedInputs.some((d) => d.startsWith("wf-a (tree "))).toBe(true);
		rmSync(join(wtA.path, "extra-untracked.txt"), { force: true });
		expect(inspect(snapRec).exact).toBe(true);

		// 6) Any failed Git probe on a dirty input fails closed (unknownProbes, never exact).
		const nonGitDir = mkdtempSync(join(tmpdir(), "snapshot-dirty-probe-"));
		try {
			writeFileSync(join(nonGitDir, "placeholder.txt"), "not a repo\n");
			const probeFailed = inspectSnapshotDrift(snapRec, (id) =>
				id === "wf-a" ? { ...wtA, path: nonGitDir } : rt.worktreeOf(id),
			);
			expect(probeFailed.exact).toBe(false);
			expect(probeFailed.unknownProbes.some((p) => p.startsWith("wf-a"))).toBe(true);
		} finally {
			rmSync(nonGitDir, { recursive: true, force: true });
		}

		// 7) A legacy record whose dirty input carries no treeOid keeps the old fail-closed rules (never exact).
		const legacyRecord = {
			...snapRec,
			snapshotMeta: {
				...snapRec.snapshotMeta!,
				inputs: snapRec.snapshotMeta!.inputs.map((i) => ({ id: i.id, commit: i.commit })),
			},
		};
		const legacyDrift = inspectSnapshotDrift(legacyRecord, (id) => rt.worktreeOf(id));
		expect(legacyDrift.exact).toBe(false);
		expect(legacyDrift.driftedInputs.some((d) => d.startsWith("wf-a"))).toBe(true);

		// 8) Committing the dirty content moves the input HEAD and keeps the commit-transition drift reason.
		git(wtA.path, ["add", "-A"]);
		git(wtA.path, ["commit", "-m", "commit dirty input"]);
		const movedHead = git(wtA.path, ["rev-parse", "HEAD"]);
		const committed = inspect(snapRec);
		expect(committed.exact).toBe(false);
		expect(committed.driftedInputs).toContain(`wf-a (${headBefore.slice(0, 8)} → ${movedHead.slice(0, 8)})`);
	});

	it("keeps commit-OID drift identity for clean snapshot inputs without recording dirty head/treeOid identity", () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtB = createWorktree({ root: dir, taskId: "wf-b", owner: "alice" });
		writeFileSync(join(wtB.path, "b.txt"), "beta\n");
		git(wtB.path, ["add", "b.txt"]);
		git(wtB.path, ["commit", "-m", "wf-b"]);
		const cleanCommit = git(wtB.path, ["rev-parse", "HEAD"]);

		const rt = createRuntime(dir);
		const snap = rt.createIntegrationSnapshot(["wf-b"], { owner: "boss" });
		expect(snap.ok, snap.message).toBe(true);
		const snapRec = rt.worktreeOf(snap.record!.taskId)!;
		const input = snapRec.snapshotMeta?.inputs[0];
		expect(input?.commit).toBe(cleanCommit);
		expect(input?.head).toBeUndefined();
		expect(input?.treeOid).toBeUndefined();
		const objectsBefore = readdirSync(join(dir, ".git", "objects"), { recursive: true }).map(String).sort();
		expect(inspectSnapshotDrift(snapRec, (id) => rt.worktreeOf(id)).exact).toBe(true);
		expect(
			readdirSync(join(dir, ".git", "objects"), { recursive: true }).map(String).sort(),
			"clean-input drift inspection must add no object to the repository object store",
		).toEqual(objectsBefore);

		// A new commit on the clean input drifts and keeps the commit-transition reason.
		writeFileSync(join(wtB.path, "b.txt"), "beta-v2\n");
		git(wtB.path, ["add", "b.txt"]);
		git(wtB.path, ["commit", "-m", "wf-b v2"]);
		const movedCommit = git(wtB.path, ["rev-parse", "HEAD"]);
		const drift = inspectSnapshotDrift(snapRec, (id) => rt.worktreeOf(id));
		expect(drift.exact).toBe(false);
		expect(drift.driftedInputs).toContain(`wf-b (${cleanCommit.slice(0, 8)} → ${movedCommit.slice(0, 8)})`);
	});
});

describe("snapshot-verified atomic department merge (worktree merge snapshotId)", () => {
	function setupDeptWithThreeLinearUnits(dir: string) {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Lead", role: "manager", department: "eng" }]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const deptRes = rt.ensureDepartmentWorktree("eng", { owner: "m1" });
		expect(deptRes.ok, deptRes.message).toBe(true);
		const deptWt = deptRes.ok ? deptRes.record : undefined;
		expect(deptWt).toBeDefined();

		const addUnit = (wfId: string, file: string, content: string, subject: string) => {
			writeFileSync(join(deptWt!.path, file), content, "utf8");
			git(deptWt!.path, ["add", file]);
			git(deptWt!.path, ["commit", "-m", `${subject}\n\nSteward-Unit: ${wfId}`]);
		};
		addUnit("wf-u1", "u1.txt", "unit-1\n", "feat: add u1");
		addUnit("wf-u2", "u2.txt", "unit-2\n", "feat: add u2");
		addUnit("wf-u3", "u3.txt", "unit-3\n", "feat: add u3");

		return { paths, rt, deptWt: deptWt!, bossMessages };
	}

	it("materializes linear dept snapshot, verifies via bg_task, lands atomically with tree CAS + trailers, and auto-cleans snap-*", async () => {
		const dir = initRepo();
		const { rt, deptWt, bossMessages } = setupDeptWithThreeLinearUnits(dir);
		const wtTool = createWorktreeTool(() => rt);
		const bgTool = createBgTaskTool(() => rt);

		// 1) Snapshot subset [wf-u1, wf-u2] linearly
		const snapRes = await wtTool.execute(
			"snap-dept-linear",
			{ action: "snapshot", id: deptWt.taskId, strategy: "linear", units: ["wf-u1", "wf-u2"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(snapRes.isError).toBeFalsy();
		const snapText = snapRes.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
		const snapDetails = snapRes.details as {
			snapshotId: string;
			baseHead: string;
			resultTree: string;
			commits: number;
			status: string;
			conflicts: string[];
		};
		expect(snapDetails.snapshotId).toMatch(/^snap-/);
		expect(snapDetails.commits).toBe(2);
		expect(snapDetails.status).toBe("clean");
		expect(snapDetails.conflicts).toEqual([]);
		expect(snapDetails.resultTree).toMatch(/^[0-9a-f]{40}$/);
		expect(snapText).toContain("commits: 2");
		expect(snapText).toContain(`worktree({ action: "merge", snapshotId: "${snapDetails.snapshotId}" })`);

		// 2) Verify inside snapshot via bg_task (confirming u1 & u2 exist while u3 is absent)
		const bgRes = await bgTool.execute(
			"bg-dept-snap",
			{
				action: "start",
				snapshotId: snapDetails.snapshotId,
				command:
					'node -e "const fs = require(\'fs\'); if (!fs.existsSync(\'u1.txt\') || !fs.existsSync(\'u2.txt\') || fs.existsSync(\'u3.txt\')) process.exit(1)"',
				label: "verify-linear-subset",
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(bgRes.isError).toBeFalsy();
		const bgId = (bgRes.details as { id: string }).id;
		await waitFor(() => bossMessages.some((m) => m.includes(bgId)));

		// 3) Land atomically using worktree({ action: "merge", snapshotId })
		const mergeRes = await wtTool.execute(
			"merge-dept-snap",
			{ action: "merge", snapshotId: snapDetails.snapshotId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(mergeRes.isError, JSON.stringify(mergeRes.content)).toBeFalsy();
		const mergeDetails = mergeRes.details as {
			ok: boolean;
			snapshotId: string;
			sourceId: string;
			strategy: string;
			baseHead: string;
			resultTree: string;
			commits: number;
			landedUnits: Array<{ unitId: string }>;
			heldBackUnits: string[];
			keepWorktree: boolean;
			snapshotCleaned: boolean;
		};
		expect(mergeDetails.ok).toBe(true);
		expect(mergeDetails.snapshotId).toBe(snapDetails.snapshotId);
		expect(mergeDetails.sourceId).toBe(deptWt.taskId);
		expect(mergeDetails.strategy).toBe("linear");
		expect(mergeDetails.baseHead).toBe(snapDetails.baseHead);
		expect(mergeDetails.resultTree).toBe(snapDetails.resultTree);
		expect(mergeDetails.commits).toBe(2);
		expect(mergeDetails.landedUnits.map((u) => u.unitId)).toEqual(["wf-u1", "wf-u2"]);
		expect(mergeDetails.heldBackUnits).toEqual(["wf-u3"]);
		expect(mergeDetails.keepWorktree).toBe(true);
		expect(mergeDetails.snapshotCleaned).toBe(true);

		// Target tree matches verified snapshot tree bit-for-bit, linear commits keep Steward-Unit trailers, and snap-* is gone.
		expect(headTreeOf(dir)).toBe(snapDetails.resultTree);
		expect(existsSync(join(dir, "u1.txt"))).toBe(true);
		expect(existsSync(join(dir, "u2.txt"))).toBe(true);
		expect(existsSync(join(dir, "u3.txt"))).toBe(false);
		expect(git(dir, ["log", "-n", "2", "--format=%B"])).toContain("Steward-Unit: wf-u1");
		expect(git(dir, ["log", "-n", "2", "--format=%B"])).toContain("Steward-Unit: wf-u2");
		expect(rt.worktreeOf(snapDetails.snapshotId)).toBeUndefined();
		expect(rt.worktreeOf(deptWt.taskId)?.landings?.map((l) => l.unitId)).toEqual(["wf-u1", "wf-u2"]);

		// 4) Remaining unit wf-u3 can also be snapshotted and landed via worktree({ action: "merge", id: snapId })
		const snap2 = await wtTool.execute(
			"snap-dept-u3",
			{ action: "snapshot", id: deptWt.taskId, strategy: "linear", units: ["wf-u3"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(snap2.isError).toBeFalsy();
		const snap2Id = (snap2.details as { snapshotId: string }).snapshotId;
		const snap2Tree = (snap2.details as { resultTree: string }).resultTree;
		const merge2 = await wtTool.execute(
			"merge-dept-snap-by-id",
			{ action: "merge", id: snap2Id },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(merge2.isError, JSON.stringify(merge2.content)).toBeFalsy();
		expect(headTreeOf(dir)).toBe(snap2Tree);
		expect(existsSync(join(dir, "u3.txt"))).toBe(true);
		expect(rt.worktreeOf(snap2Id)).toBeUndefined();
		expect(rt.worktreeOf(deptWt.taskId)).toBeUndefined();
	});

	it("fails closed when target baseHead drifts, source dept branch drifts, or a bg_task is still running on the snapshot", async () => {
		const dir = initRepo();
		const { rt, deptWt } = setupDeptWithThreeLinearUnits(dir);
		const wtTool = createWorktreeTool(() => rt);
		const bgTool = createBgTaskTool(() => rt);

		// 1) Busy bg_task refuses merge while running
		const snapBusyRes = await wtTool.execute(
			"snap-busy",
			{ action: "snapshot", id: deptWt.taskId, strategy: "linear", units: ["wf-u1"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		const snapBusyId = (snapBusyRes.details as { snapshotId: string }).snapshotId;
		const runningBg = await bgTool.execute(
			"bg-slow",
			{ action: "start", snapshotId: snapBusyId, command: 'node -e "setTimeout(() => {}, 30000)"', label: "slow-check" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(runningBg.isError).toBeFalsy();
		const slowBgId = (runningBg.details as { id: string }).id;
		const busyMerge = await wtTool.execute(
			"merge-while-busy",
			{ action: "merge", snapshotId: snapBusyId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(busyMerge.isError).toBe(true);
		expect(busyMerge.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")).toContain("running bg_task");
		await bgTool.execute("cancel-slow", { action: "cancel", id: slowBgId }, undefined, undefined, fakeCtx());

		// 2) Base drift refuses merge without modifying master
		const baseBefore = git(dir, ["rev-parse", "HEAD"]);
		writeFileSync(join(dir, "other.txt"), "moved-base\n", "utf8");
		git(dir, ["add", "other.txt"]);
		git(dir, ["commit", "-m", "advance master"]);
		const movedBase = git(dir, ["rev-parse", "HEAD"]);
		expect(movedBase).not.toBe(baseBefore);

		const driftedBaseMerge = await wtTool.execute(
			"merge-base-drifted",
			{ action: "merge", snapshotId: snapBusyId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(driftedBaseMerge.isError).toBe(true);
		expect(driftedBaseMerge.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")).toContain("no longer an exact match");
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(movedBase);
		expect(existsSync(join(dir, "u1.txt"))).toBe(false);
		expect(rt.worktreeOf(snapBusyId)).toBeDefined();

		// 3) Source department commit drift refuses merge cleanly
		const snapFresh = await wtTool.execute(
			"snap-fresh",
			{ action: "snapshot", id: deptWt.taskId, strategy: "linear", units: ["wf-u1"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		const snapFreshId = (snapFresh.details as { snapshotId: string }).snapshotId;
		writeFileSync(join(deptWt.path, "u4.txt"), "unit-4\n", "utf8");
		git(deptWt.path, ["add", "u4.txt"]);
		git(deptWt.path, ["commit", "-m", "feat: u4\n\nSteward-Unit: wf-u4"]);

		const driftedSrcMerge = await wtTool.execute(
			"merge-src-drifted",
			{ action: "merge", snapshotId: snapFreshId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(driftedSrcMerge.isError).toBe(true);
		expect(driftedSrcMerge.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")).toContain("no longer an exact match");
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(movedBase);
		expect(existsSync(join(dir, "u1.txt"))).toBe(false);
	});

	it("rolls back cleanly without recording landings if the post-replay tree ever mismatches expectedFinalTreeSha", () => {
		const dir = initRepo();
		const { rt, deptWt } = setupDeptWithThreeLinearUnits(dir);
		const headBefore = git(dir, ["rev-parse", "HEAD"]);
		const deptHead = git(deptWt.path, ["rev-parse", "HEAD"]);

		const res = linearMergeDepartmentUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "eng",
			units: ["wf-u1", "wf-u2"],
			teamName: rt.paths.teamName,
			snapshotVerification: {
				snapshotId: "snap-fake-mismatch",
				expectedBaseCommit: headBefore,
				expectedSourceCommit: deptHead,
				expectedFinalTreeSha: "0".repeat(40),
			},
		});
		expect(res.ok).toBe(false);
		expect(res.message).toContain("does not match verified snapshot snap-fake-mismatch");
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBefore);
		expect(existsSync(join(dir, "u1.txt"))).toBe(false);
		expect(rt.worktreeOf(deptWt.taskId)?.landings ?? []).toEqual([]);
	});

	it("refuses workflow-combination snapshots, conflicting parameter overrides, and dirty squash snapshots; supports clean squash dept snapshots and nested manager RPC snapshots", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m_eng", codename: "EngLead", role: "manager", department: "eng" },
			{ name: "m_sub", codename: "SubLead", role: "worker", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
		]);
		createDepartment(team, paths, { name: "sub", parent: "eng", manager: "m_sub" });
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const wtTool = createWorktreeTool(() => rt);

		// 1) Workflow snapshot refused with finish_wf guidance
		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "w1" });
		writeFileSync(join(wtA.path, "a.txt"), "alpha\n", "utf8");
		git(wtA.path, ["add", "a.txt"]);
		git(wtA.path, ["commit", "-m", "wf-a"]);
		const wfSnap = await wtTool.execute("snap-wf", { action: "snapshot", id: "wf-a" }, undefined, undefined, fakeCtx());
		const wfSnapId = (wfSnap.details as { snapshotId: string }).snapshotId;

		const wfSnapMerge = await wtTool.execute(
			"merge-wf-snap",
			{ action: "merge", snapshotId: wfSnapId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(wfSnapMerge.isError).toBe(true);
		expect(wfSnapMerge.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")).toContain("finish_wf");

		// 2) Parameter conflicts refused
		const badCombine = await wtTool.execute(
			"merge-bad-combine",
			{ action: "merge", id: wfSnapId, snapshotId: wfSnapId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(badCombine.isError).toBe(true);
		const badOverride = await wtTool.execute(
			"merge-bad-override",
			{ action: "merge", snapshotId: wfSnapId, strategy: "linear" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(badOverride.isError).toBe(true);
		const badAction = await wtTool.execute(
			"show-bad-snap",
			{ action: "show", snapshotId: wfSnapId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(badAction.isError).toBe(true);

		// 3) Nested sub-department linear snapshot merged via Manager RPC onto eng department branch
		const engRes = rt.ensureDepartmentWorktree("eng", { owner: "m_eng" });
		expect(engRes.ok).toBe(true);
		const subRes = rt.ensureDepartmentWorktree("sub", { owner: "m_sub" });
		expect(subRes.ok).toBe(true);
		const engWt = engRes.ok ? engRes.record : undefined;
		const subWt = subRes.ok ? subRes.record : undefined;
		writeFileSync(join(subWt!.path, "sub1.txt"), "sub-1\n", "utf8");
		git(subWt!.path, ["add", "sub1.txt"]);
		git(subWt!.path, ["commit", "-m", "feat: sub1\n\nSteward-Unit: wf-sub1"]);

		const host = (rt as unknown as { host: Parameters<typeof executeMemberWorktree>[0] }).host;
		const mEngMember = rt.reload().members.m_eng!;
		const mgrSnap = await executeMemberWorktree(host, mEngMember, {
			kind: "worktree",
			requestId: "req-mgr-snap",
			generation: mEngMember.generation ?? 1,
			action: "snapshot",
			taskId: subWt!.taskId,
			strategy: "linear",
			units: ["wf-sub1"],
		});
		expect(mgrSnap.ok, mgrSnap.text).toBe(true);
		const mgrSnapId = (mgrSnap.details as { snapshotId: string }).snapshotId;
		const mgrSnapTree = (mgrSnap.details as { resultTree: string }).resultTree;

		const mgrMerge = await executeMemberWorktree(host, mEngMember, {
			kind: "worktree",
			requestId: "req-mgr-merge",
			generation: mEngMember.generation ?? 1,
			action: "merge",
			snapshotId: mgrSnapId,
			keepWorktree: true,
		});
		expect(mgrMerge.ok, mgrMerge.text).toBe(true);
		expect(headTreeOf(engWt!.path)).toBe(mgrSnapTree);
		expect(existsSync(join(engWt!.path, "sub1.txt"))).toBe(true);
		expect(rt.worktreeOf(mgrSnapId)).toBeUndefined();

		// 4) Clean squash department snapshot from eng onto master lands atomically & cleans up snap-*
		const engSnap = await wtTool.execute(
			"snap-eng-squash",
			{ action: "snapshot", id: engWt!.taskId, strategy: "squash" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(engSnap.isError).toBeFalsy();
		const engSnapId = (engSnap.details as { snapshotId: string }).snapshotId;
		const engSnapTree = (engSnap.details as { resultTree: string }).resultTree;
		const engMerge = await wtTool.execute(
			"merge-eng-squash-snap",
			{ action: "merge", snapshotId: engSnapId, keepWorktree: true, message: "feat(eng): land verified snapshot" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(engMerge.isError, JSON.stringify(engMerge.content)).toBeFalsy();
		expect(headTreeOf(dir)).toBe(engSnapTree);
		expect(existsSync(join(dir, "sub1.txt"))).toBe(true);
		expect(git(dir, ["log", "-1", "--format=%s"])).toBe("feat(eng): land verified snapshot");
		expect(rt.worktreeOf(engSnapId)).toBeUndefined();

		// 5) Dirty-captured squash department snapshot is refused fail-closed
		writeFileSync(join(engWt!.path, "dirty.txt"), "uncommitted\n", "utf8");
		const dirtySnap = await wtTool.execute(
			"snap-eng-dirty",
			{ action: "snapshot", id: engWt!.taskId, strategy: "squash" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(dirtySnap.isError).toBeFalsy();
		const dirtySnapId = (dirtySnap.details as { snapshotId: string }).snapshotId;
		const dirtyMerge = await wtTool.execute(
			"merge-eng-dirty-snap",
			{ action: "merge", snapshotId: dirtySnapId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(dirtyMerge.isError).toBe(true);
		expect(dirtyMerge.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")).toContain("uncommitted changes");
	});
});

describe("workflow explicit integration snapshot binding (create_wf snapshotId)", () => {
	it("binds Explorer cwd read-only to snap-*, holds snapshot during inspection, releases without deleting, and records Tree Provenance attestation", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "alice", role: "worker", department: "" },
			{ name: "exp1", codename: "Scout", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		writeFileSync(join(wtA.path, "feature.txt"), "from-wf-a\n");
		git(wtA.path, ["add", "feature.txt"]);
		git(wtA.path, ["commit", "-m", "feat: add feature.txt"]);

		const bossMessages: string[] = [];
		const rt = createRuntime(dir, bossMessages);
		const setDirs: Array<{ member: string; dir: string | undefined }> = [];
		const releasedDirs: Array<{ member: string; expectedDir?: string }> = [];
		const runPrompts: Array<{ member: string; prompt: string }> = [];
		let resolveExplorer!: (out: { status: "done" | "failed"; text: string }) => void;

		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async (member: string, targetDir: string | undefined) => {
			setDirs.push({ member, dir: targetDir });
		};
		rt.pool.releaseMemberDir = async (member: string, expectedDir?: string) => {
			releasedDirs.push({ member, expectedDir });
			return { confirmed: true };
		};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string) => {
			runPrompts.push({ member, prompt });
			return new Promise((resolve) => {
				resolveExplorer = resolve;
			});
		};

		const snapRes = rt.createIntegrationSnapshot(["wf-a"], { owner: "boss" });
		expect(snapRes.ok, snapRes.message).toBe(true);
		const snapRec = snapRes.ok ? snapRes.record : undefined;
		expect(snapRec).toBeDefined();
		const snapId = snapRec!.taskId;
		const snapTree = snapRec!.snapshotMeta!.treeSha;

		// 1) Preview shows snapshot binding & automatic settlement without side effects
		const preview = await rt.createWf("boss", {
			target: "exp1",
			independent: true,
			snapshotId: snapId,
			goal: "Independently inspect this integration snapshot",
			preview: true,
		});
		expect(preview.ok, preview.message).toBe(true);
		expect(preview.preview).toBe(true);
		expect(preview.message).toContain(`snapshot=${snapId}`);
		expect(preview.message).toContain("read-only integration snapshot");
		expect(preview.message).toContain("automatic");

		// 2) Launch 1-node shortcut bound directly to snap-*
		const launched = await rt.createWf("boss", {
			target: "exp1",
			independent: true,
			snapshotId: snapId,
			goal: "Independently inspect this integration snapshot",
		});
		expect(launched.ok, launched.message).toBe(true);
		const wfId = launched.wfId!;

		await waitFor(() => runPrompts.length === 1);

		// Session cwd was bound directly to the snapshot worktree (read-only, no pipeline worktree created)
		expect(setDirs.some((e) => e.member === "exp1" && e.dir === snapRec!.path)).toBe(true);
		const liveWf = readWorkflowLedger(paths).workflows[wfId];
		expect(liveWf?.worktreeId).toBeUndefined();
		expect(liveWf?.nodes.step?.snapshotId).toBe(snapId);
		expect(liveWf?.nodes.step?.startArtifactDigest).toBe(`git:${snapTree}`);

		// Assigned task brief carries structured [SNAPSHOT SUBJECT] with path, HEAD, Tree, Base, Inputs, and soft verdict hint
		const stepTaskId = liveWf!.nodes.step!.taskId!;
		const assigned = rt.assignedTasks.get(stepTaskId);
		const briefContext = assigned?.brief?.context ?? "";
		expect(briefContext).toContain(`[SNAPSHOT SUBJECT] ${snapId}`);
		expect(briefContext).toContain(snapRec!.path);
		expect(briefContext).toContain(snapTree.slice(0, 12));
		expect(briefContext).toContain("wf-a");
		expect(assigned?.text ?? "").toContain('deliver({ verdict: "pass" | "fail" })');

		// 3) Snapshot is held while inspection is running: drop is refused
		const wtTool = createWorktreeTool(() => rt);
		const blockedDrop = await wtTool.execute(
			"drop-held",
			{ action: "drop", id: snapId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(blockedDrop.isError).toBe(true);
		expect(blockedDrop.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")).toMatch(/running workflow|in use/i);

		// 4) Explorer delivers verdict: "pass" -> auto-completes, releases hold & cwd, preserves snapshot, records Tree Provenance
		const sender = rt.reload().members.exp1!;
		const deliv = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: "pass" | "fail" };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId: stepTaskId,
			expectedVersion: 1,
			fields: {
				summary: "Verified integration snapshot cleanly",
				verdict: "pass",
			},
		});
		expect(deliv.ok, deliv.text).toBe(true);
		resolveExplorer({ status: "done", text: "delivered" });

		await waitFor(() => !readWorkflowLedger(paths).workflows[wfId]);
		await waitFor(() => releasedDirs.some((e) => e.member === "exp1" && e.expectedDir === snapRec!.path));

		// Snapshot itself MUST remain intact on disk for subsequent merge/drop!
		expect(rt.worktreeOf(snapId)).toBeDefined();
		expect(existsSync(snapRec!.path)).toBe(true);

		// Reviewer attestation is recorded in verification/<snapId>.json bound to exact treeSha
		const verLedger = readTaskVerification(paths, snapId);
		const revEntry = verLedger.entries.find((e) => e.source === "reviewer" && e.verificationId === `${wfId}/step`);
		expect(revEntry).toBeDefined();
		expect(revEntry?.ok).toBe(true);
		expect(revEntry?.verificationScope).toBe("git_tree");
		expect(revEntry?.fingerprint).toBe(`git:${snapTree}`);
		expect(revEntry?.actor).toBe("exp1");

		// worktree show surfaces the verified reviewer attestation in Tree Provenance
		const shown = rt.inspectWorktree(snapId, { detail: "summary" });
		expect(shown.ok).toBe(true);
		expect(shown.message).toContain("current");
		expect(shown.message).toContain(`${wfId}/step`);

		// Completion card surfaces snapshot provenance
		expect(bossMessages.some((m) => m.includes("[WF COMPLETED]") && m.includes(snapId) && m.includes("pass attested"))).toBe(true);

		// Now that inspection finished, dropping the snapshot succeeds cleanly
		const dropAfter = await wtTool.execute(
			"drop-after",
			{ action: "drop", id: snapId },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(dropAfter.isError, JSON.stringify(dropAfter.content)).toBeFalsy();
		expect(rt.worktreeOf(snapId)).toBeUndefined();
	});

	it("supports presets and { run, snapshotId } -> Explorer pipeline, holding snapshot for waiting nodes and recording both host & reviewer attestations", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "alice", role: "worker", department: "" },
			{ name: "exp1", codename: "Lens", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		writeFileSync(join(wtA.path, "only-in-snap.txt"), "hello-snap\n");
		git(wtA.path, ["add", "only-in-snap.txt"]);
		git(wtA.path, ["commit", "-m", "feat: only-in-snap"]);

		const rt = createRuntime(dir);
		const runPrompts: Array<{ member: string; prompt: string }> = [];
		let resolveExplorer!: (out: { status: "done" | "failed"; text: string }) => void;

		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string) => {
			runPrompts.push({ member, prompt });
			return new Promise((resolve) => {
				resolveExplorer = resolve;
			});
		};

		const snapRes = rt.createIntegrationSnapshot(["wf-a"], { owner: "boss" });
		expect(snapRes.ok, snapRes.message).toBe(true);
		const snapRec = snapRes.ok ? snapRes.record : undefined;
		expect(snapRec).toBeDefined();
		const snapId = snapRec!.taskId;
		const snapTree = snapRec!.snapshotMeta!.treeSha;

		// `only-in-snap.txt` does NOT exist in master root — only in snap-*!
		expect(existsSync(join(dir, "only-in-snap.txt"))).toBe(false);

		const created = await rt.createWf("boss", {
			presets: {
				snapAudit: {
					target: "exp1",
					independent: true,
					snapshotId: snapId,
					instructions: "Verify only-in-snap.txt strictly inside the snapshot.",
				},
			},
			nodes: {
				check: { run: ["test -f only-in-snap.txt"], snapshotId: snapId },
				inspect: { use: "snapAudit", goal: "Inspect snapshot contents" },
			},
			edges: "check -> inspect",
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		await waitFor(() => runPrompts.length === 1);
		const liveWf = readWorkflowLedger(paths).workflows[wfId];
		expect(liveWf?.nodes.check?.state).toBe("passed");
		expect(liveWf?.nodes.check?.artifactDigest).toBe(`git:${snapTree}`);
		expect(liveWf?.worktreeId).toBeUndefined();

		// Host check attestation is already recorded on snap-*
		const verAfterCheck = readTaskVerification(paths, snapId);
		expect(verAfterCheck.entries.some((e) => e.source === "host" && e.verificationId === `${wfId}/check` && e.ok)).toBe(true);

		const stepTaskId = liveWf!.nodes.inspect!.taskId!;
		const sender = rt.reload().members.exp1!;
		const delivPipe = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: "pass" | "fail" };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId: stepTaskId,
			expectedVersion: 1,
			fields: {
				summary: "Independent inspection passed",
				verdict: "pass",
			},
		});
		expect(delivPipe.ok, delivPipe.text).toBe(true);
		resolveExplorer({ status: "done", text: "done" });

		await waitFor(() => !readWorkflowLedger(paths).workflows[wfId]);
		const verFinal = readTaskVerification(paths, snapId);
		expect(verFinal.entries.some((e) => e.source === "host" && e.verificationId === `${wfId}/check` && e.ok)).toBe(true);
		expect(verFinal.entries.some((e) => e.source === "reviewer" && e.verificationId === `${wfId}/inspect` && e.ok)).toBe(true);
		expect(rt.worktreeOf(snapId)).toBeDefined();
	});

	it("skips Tree Provenance attestation and warns if snapshot mutates during review", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "alice", role: "worker", department: "" },
			{ name: "exp1", codename: "Watch", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		writeFileSync(join(wtA.path, "clean.txt"), "v1\n");
		git(wtA.path, ["add", "clean.txt"]);
		git(wtA.path, ["commit", "-m", "feat: clean"]);

		const bossMessages: string[] = [];
		const warnings: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMessages.push(text);
				return true;
			},
			onWarning: (w) => warnings.push(w),
			idleCoalesceMs: 0,
		});
		runtimes.push(rt);
		let resolveExplorer!: (out: { status: "done" | "failed"; text: string }) => void;
		let started = false;

		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async () => {
			started = true;
			return new Promise((resolve) => {
				resolveExplorer = resolve;
			});
		};

		const snapRes = rt.createIntegrationSnapshot(["wf-a"], { owner: "boss" });
		expect(snapRes.ok).toBe(true);
		const snapRec = snapRes.ok ? snapRes.record : undefined;
		const snapId = snapRec!.taskId;

		const launched = await rt.createWf("boss", {
			target: "exp1",
			independent: true,
			snapshotId: snapId,
			goal: "Inspect clean snapshot",
		});
		expect(launched.ok, launched.message).toBe(true);
		const wfId = launched.wfId!;
		await waitFor(() => started);

		// Tamper with snapshot directory mid-review
		writeFileSync(join(snapRec!.path, "tamper.txt"), "dirty\n");

		const stepTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
		const sender = rt.reload().members.exp1!;
		const delivDrift = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: "pass" | "fail" };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId: stepTaskId,
			expectedVersion: 1,
			fields: {
				summary: "Looks good",
				verdict: "pass",
			},
		});
		expect(delivDrift.ok, delivDrift.text).toBe(true);
		resolveExplorer({ status: "done", text: "done" });

		await waitFor(() => !readWorkflowLedger(paths).workflows[wfId]);
		const verLedger = readTaskVerification(paths, snapId);
		expect(verLedger.entries.filter((e) => e.source === "reviewer")).toHaveLength(0);
		expect(warnings.some((w) => w.includes(snapId) && w.includes("drifted"))).toBe(true);
		expect(bossMessages.some((m) => m.includes("DRIFTED (attestation skipped)"))).toBe(true);
	});

	it("fails closed on writable targets, pure joins, missing/non-snapshot IDs, dirty snapshots, and out-of-scope managers", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "alice", role: "worker", department: "" },
			{ name: "exp1", codename: "Audit", role: "explorer", department: "" },
			{ name: "m_eng", role: "manager", department: "eng" },
			{ name: "eng_exp", codename: "EngExp", role: "explorer", department: "eng" },
		]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		writeFileSync(join(wtA.path, "x.txt"), "x\n");
		git(wtA.path, ["add", "x.txt"]);
		git(wtA.path, ["commit", "-m", "feat: x"]);

		const rt = createRuntime(dir);
		const bossSnap = rt.createIntegrationSnapshot(["wf-a"], { owner: "boss" });
		expect(bossSnap.ok).toBe(true);
		const bossSnapRec = bossSnap.ok ? bossSnap.record : undefined;
		expect(bossSnapRec).toBeDefined();
		const snapId = bossSnapRec!.taskId;

		// 1) Writable worker without readOnly is refused
		const writableRefused = await rt.createWf("boss", {
			target: "alice",
			snapshotId: snapId,
			goal: "Edit snapshot",
		});
		expect(writableRefused.ok).toBe(false);
		expect(writableRefused.message).toMatch(/read-only/i);

		// 2) Pure join node with snapshotId is refused
		const joinRefused = await rt.createWf("boss", {
			nodes: {
				a: { target: "exp1", independent: true, goal: "Check" },
				j: { join: "all", snapshotId: snapId },
			},
			edges: "a -> j",
		});
		expect(joinRefused.ok).toBe(false);
		expect(joinRefused.message).toMatch(/Join node "j"/);

		// 3) Missing snapshotId or non-snapshot worktree ID is refused
		const missingRefused = await rt.createWf("boss", {
			target: "exp1",
			independent: true,
			snapshotId: "snap-missing00",
			goal: "Check missing",
		});
		expect(missingRefused.ok).toBe(false);
		expect(missingRefused.message).toMatch(/does not exist/i);

		const nonSnapRefused = await rt.createWf("boss", {
			target: "exp1",
			independent: true,
			snapshotId: "wf-a",
			goal: "Check wf-a",
		});
		expect(nonSnapRefused.ok).toBe(false);
		expect(nonSnapRefused.message).toMatch(/not a user-created integration snapshot/i);

		// 4) Out-of-scope Manager cannot bind Boss's snapshot
		const outOfScopeRefused = await rt.createWf("m_eng", {
			target: "eng_exp",
			independent: true,
			snapshotId: snapId,
			goal: "Inspect boss snapshot",
		});
		expect(outOfScopeRefused.ok).toBe(false);
		expect(outOfScopeRefused.message).toMatch(/outside your department's scope/i);

		// 5) Dirty snapshot is refused at creation time
		writeFileSync(join(bossSnapRec!.path, "dirty.txt"), "bad\n");
		const dirtyRefused = await rt.createWf("boss", {
			target: "exp1",
			independent: true,
			snapshotId: snapId,
			goal: "Inspect dirty snapshot",
		});
		expect(dirtyRefused.ok).toBe(false);
		expect(dirtyRefused.message).toMatch(/integrity check|uncommitted/i);
	});
});
