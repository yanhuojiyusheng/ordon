import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createWorktreeTool } from "../../src/tools/boss/worktree.ts";
import { createMemberWorktreeTool } from "../../src/tools/member/worktree.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, ownWorkflow, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { WorktreeEvent } from "../../src/workflow/runtime-types.ts";
import { renderAwaitingSettlementWorkflowsBlock } from "../../src/workflow/settlement-summary.ts";
import { TaskStore } from "../../src/workflow/task-store.ts";
import { readTaskVerification, recordTaskVerification } from "../../src/workflow/verification-store.ts";
import { serializeLiveWorkflowForJson } from "../../src/workflow/wf-snapshot.ts";
import { checkpointSharedWorktreeForStep } from "../../src/workflow/worktree-coordinator.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { contentText, freshRepo, TOOL_CTX, trackRuntime } from "./_worktree-fixture.ts";

function commitFile(dir: string, relPath: string, content: string, message: string): void {
	writeFileSync(join(dir, relPath), content, "utf8");
	const add = wt.git(dir, ["add", relPath]);
	expect(add.ok, `git add ${relPath} failed: ${add.stderr}`).toBe(true);
	const commit = wt.git(dir, ["commit", "-m", message]);
	expect(commit.ok, `git commit ${relPath} failed: ${commit.stderr}`).toBe(true);
}

function makeWorkflowRecord(
	overrides: Partial<GraphWorkflowRecord> & Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
): GraphWorkflowRecord {
	const now = Date.now();
	const id = overrides.id;
	return {
		version: 3,
		round: 1,
		reworkCount: 0,
		worktreeId: id,
		contributors: ["w1"],
		entryNodes: ["work"],
		outputNodes: ["gate"],
		status: "awaiting_settlement",
		nodes: {
			work: {
				id: "work",
				kind: "agent",
				target: "w1",
				assignedMember: "w1",
				taskId: `t-${id}-work`,
				pipe: "summary",
				state: "done",
				activations: 1,
				outputSummary: "implemented feature",
				updatedAt: now,
			},
			gate: {
				id: "gate",
				kind: "run",
				run: ["pnpm check"],
				pipe: "none",
				state: "passed",
				verdict: "pass",
				activations: 1,
				gateResults: [
					{
						command: "pnpm check",
						ok: true,
						exitCode: 0,
						durationMs: 1200,
					},
				],
				updatedAt: now,
			},
		},
		nodeOrder: ["work", "gate"],
		edges: [{ id: "e1", from: "work", to: "gate", when: "always", back: false }],
		edgeStates: { e1: { token: "fired", runs: 1 } },
		edgeSeq: 1,
		activitySeq: 1,
		createdAt: now - 5_000,
		roundStartedAt: now - 5_000,
		enteredSettlementAt: now - 1_000,
		updatedAt: now,
		...overrides,
	};
}

function seedWorkflow(dir: string, wf: GraphWorkflowRecord): void {
	const paths = stewardPaths(dir);
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wf.id] = wf;
		markDirty();
	});
}

function createBootstrappedRuntime(dir: string): StewardRuntime {
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", role: "worker", department: "" },
		{ name: "m1", role: "manager", department: "eng" },
		{ name: "w2", role: "worker", department: "eng" },
		{ name: "m2", role: "manager", department: "ops" },
	]);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(rt);
	return rt;
}

describe("workflow worktree baseline sync (worktree action: sync)", () => {
	it("syncs an idle wf-* worktree cleanly against advanced main, preserves own diff, clears verification cache, and marks prior round checks stale", async () => {
		const dir = freshRepo("wf-sync-clean");
		commitFile(dir, "shared.ts", "export const v = 1;\n", "base shared");
		const runtime = createBootstrappedRuntime(dir);
		const bossWorktree = createWorktreeTool(() => runtime);

		// Allocate workflow worktree for wf-b from the old base commit.
		const wtB = wt.createWorktree({ root: dir, taskId: "wf-b", assigner: "boss" });
		commitFile(wtB.path, "b.ts", "export const b = 1;\n", "wf-b initial work");
		seedWorkflow(dir, makeWorkflowRecord({ id: "wf-b", owner: "boss", ownerDepartment: "" }));
		recordTaskVerification(runtime.paths, "wf-b", {
			command: "pnpm check",
			relCwd: ".",
			fingerprint: "fp-before-sync",
			ok: true,
			exitCode: 0,
			durationMs: 900,
			source: "host",
			at: Date.now(),
		});
		expect(readTaskVerification(runtime.paths, "wf-b").entries.length).toBe(1);

		// Sibling wf-a lands on main with new files and updated shared API.
		commitFile(dir, "a.ts", "export const a = 42;\n", "wf-a landed");
		commitFile(dir, "shared.ts", "export const v = 2;\n", "wf-a updated shared");

		// Boss syncs wf-b.
		const syncRes = await bossWorktree.execute("c1", { action: "sync", id: "wf-b" }, undefined, undefined, TOOL_CTX);
		expect(syncRes.isError, contentText(syncRes)).toBeFalsy();
		expect(contentText(syncRes)).toContain("synced");
		expect(readFileSync(join(wtB.path, "a.ts"), "utf8").trim()).toBe("export const a = 42;");
		expect(readFileSync(join(wtB.path, "shared.ts"), "utf8").trim()).toBe("export const v = 2;");
		expect(readFileSync(join(wtB.path, "b.ts"), "utf8").trim()).toBe("export const b = 1;");

		// Diff against reviewBaseOf(wtB) must contain ONLY wf-b's own file (b.ts), never a.ts!
		const reviewFiles = wt.listChangedFiles(wtB.path, wt.reviewBaseOf(wtB));
		expect(reviewFiles).toEqual(["b.ts"]);

		// Verification cache is cleared and baseSync marks round-1 gate results stale.
		expect(readTaskVerification(runtime.paths, "wf-b").entries).toEqual([]);
		const liveWf = ownWorkflow(readWorkflowLedger(runtime.paths), "wf-b");
		expect(liveWf?.baseSync?.branch).toBe("main");
		expect(liveWf?.baseSync?.afterRound).toBe(1);
		expect(liveWf?.baseSync?.conflictPending).toBeUndefined();

		const summaryLines = renderAwaitingSettlementWorkflowsBlock([{ wf: liveWf! }]).join("\n");
		expect(summaryLines).toContain("Observed: stale (1 prior run)");
		expect(summaryLines).toContain("prior checks stale");

		const jsonSnap = serializeLiveWorkflowForJson(liveWf!, { now: Date.now(), settlementInput: { wf: liveWf! } });
		expect(jsonSnap.baseSync?.checksStale).toBe(true);
		expect(jsonSnap.settlement?.runtimeChecks).toEqual({
			passed: 0,
			failed: 0,
			stale: 1,
			provenance: "observed",
			freshness: "stale",
		});

		// Second sync is an idempotent no-op.
		const syncAgain = await bossWorktree.execute("c2", { action: "sync", id: "wf-b" }, undefined, undefined, TOOL_CTX);
		expect(syncAgain.isError).toBeFalsy();
		expect(contentText(syncAgain)).toContain("already contains all the latest commits");

		// Merging wf-b into main via squash succeeds cleanly with zero hard-block.
		const merged = wt.mergeWorktree(wtB);
		expect(merged.ok, merged.reason).toBe(true);
		expect(readFileSync(join(dir, "b.ts"), "utf8").trim()).toBe("export const b = 1;");
		expect(readFileSync(join(dir, "a.ts"), "utf8").trim()).toBe("export const a = 42;");
	});

	it("refuses syncing a running workflow and auto-checkpoints dirty files on a blocked workflow", async () => {
		const dir = freshRepo("wf-sync-guards");
		const runtime = createBootstrappedRuntime(dir);
		const bossWorktree = createWorktreeTool(() => runtime);

		const wtRun = wt.createWorktree({ root: dir, taskId: "wf-run", assigner: "boss" });
		seedWorkflow(
			dir,
			makeWorkflowRecord({
				id: "wf-run",
				owner: "boss",
				ownerDepartment: "",
				status: "running",
				nodes: {
					work: {
						id: "work",
						kind: "agent",
						target: "w1",
						assignedMember: "w1",
						pipe: "summary",
						state: "running",
						activations: 1,
						updatedAt: Date.now(),
					},
				},
				nodeOrder: ["work"],
				edges: [],
				edgeStates: {},
				outputNodes: ["work"],
			}),
		);

		const wtBlocked = wt.createWorktree({ root: dir, taskId: "wf-blocked", assigner: "boss" });
		// Leave an uncommitted dirty file in the blocked workflow worktree.
		writeFileSync(join(wtBlocked.path, "wip.ts"), "export const wip = true;\n", "utf8");
		seedWorkflow(
			dir,
			makeWorkflowRecord({
				id: "wf-blocked",
				owner: "boss",
				ownerDepartment: "",
				status: "blocked",
			}),
		);

		commitFile(dir, "upstream.ts", "export const up = 1;\n", "upstream advance");

		// Running workflow must be refused.
		const runSync = await bossWorktree.execute("c1", { action: "sync", id: "wf-run" }, undefined, undefined, TOOL_CTX);
		expect(runSync.isError).toBe(true);
		expect(contentText(runSync)).toContain("still has running step");
		expect(existsSync(join(wtRun.path, "upstream.ts"))).toBe(false);

		// Blocked workflow auto-checkpoints wip.ts and pulls upstream.ts cleanly.
		const blockedSync = await bossWorktree.execute("c2", { action: "sync", id: "wf-blocked" }, undefined, undefined, TOOL_CTX);
		expect(blockedSync.isError, contentText(blockedSync)).toBeFalsy();
		expect(contentText(blockedSync)).toContain("checkpointed uncommitted changes first");
		expect(readFileSync(join(wtBlocked.path, "wip.ts"), "utf8").trim()).toBe("export const wip = true;");
		expect(readFileSync(join(wtBlocked.path, "upstream.ts"), "utf8").trim()).toBe("export const up = 1;");
	});

	it("supports Option C conflict handling: default clean abort, keep markers for rework resolution, abort: true rollback, writeScope isolation, and Host merge completion on checkpoint", async () => {
		const dir = freshRepo("wf-sync-conflict");
		commitFile(dir, "conflict.ts", "export const line = 'base';\n", "base conflict file");
		const runtime = createBootstrappedRuntime(dir);
		const bossWorktree = createWorktreeTool(() => runtime);

		const wtC = wt.createWorktree({ root: dir, taskId: "wf-c", assigner: "boss" });
		commitFile(wtC.path, "conflict.ts", "export const line = 'from-wf-c';\n", "wf-c edit");
		seedWorkflow(dir, makeWorkflowRecord({ id: "wf-c", owner: "boss", ownerDepartment: "" }));

		// Main edits the same line AND adds an unrelated file upstream-only.ts.
		commitFile(dir, "conflict.ts", "export const line = 'from-main';\n", "main edit");
		commitFile(dir, "upstream-only.ts", "export const u = 99;\n", "main unrelated file");

		// 1) Default onConflict="abort" rolls back cleanly and lists conflicting file.
		const abortedDefault = await bossWorktree.execute("c1", { action: "sync", id: "wf-c" }, undefined, undefined, TOOL_CTX);
		expect(abortedDefault.isError).toBe(true);
		expect(contentText(abortedDefault)).toContain("rolled back cleanly");
		expect(contentText(abortedDefault)).toContain("conflict.ts");
		expect(wt.pendingGitState(wtC.path)).toBeUndefined();
		expect(readFileSync(join(wtC.path, "conflict.ts"), "utf8").trim()).toBe("export const line = 'from-wf-c';");

		// 2) Explicit onConflict="keep" leaves MERGE_HEAD + conflict markers in wt-c.
		const kept = await bossWorktree.execute(
			"c2",
			{ action: "sync", id: "wf-c", onConflict: "keep" },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(kept.isError).toBe(true);
		expect(contentText(kept)).toContain("Conflict markers kept");
		expect(wt.pendingGitState(wtC.path)?.kind).toBe("merge");
		expect(ownWorkflow(readWorkflowLedger(runtime.paths), "wf-c")?.baseSync?.conflictPending).toBe(true);

		// While conflict markers remain, findUnresolvedMergeConflicts & checkpointWorktreeCommit refuse.
		const unresolved = wt.findUnresolvedMergeConflicts(wtC.path);
		expect(unresolved.pendingMerge).toBe(true);
		expect(unresolved.unresolvedFiles).toEqual(["conflict.ts"]);
		const badCp = wt.checkpointWorktreeCommit(wtC.path, "should refuse");
		expect(badCp.ok).toBe(false);

		// writeScope helper during pending merge blames ONLY conflict.ts, NOT upstream-only.ts!
		expect(wt.listStepChangedFilesForWriteScope(wtC.path)).toEqual(["conflict.ts"]);

		// 3) abort: true cleanly rolls back MERGE_HEAD and clears conflictPending baseSync.
		const rollback = await bossWorktree.execute(
			"c3",
			{ action: "sync", id: "wf-c", abort: true },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(rollback.isError, contentText(rollback)).toBeFalsy();
		expect(wt.pendingGitState(wtC.path)).toBeUndefined();
		expect(ownWorkflow(readWorkflowLedger(runtime.paths), "wf-c")?.baseSync).toBeUndefined();

		// 4) Re-sync with onConflict="keep", simulate round #2 rework resolving conflict.ts and Host checkpointing on deliver.
		const keptAgain = await bossWorktree.execute(
			"c4",
			{ action: "sync", id: "wf-c", onConflict: "keep" },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(keptAgain.isError).toBe(true);
		expect(wt.pendingGitState(wtC.path)?.kind).toBe("merge");

		// Advance workflow to round 2 (simulating create_wf({ wfId: "wf-c", ... })).
		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			const wf = ownWorkflow(ledger, "wf-c");
			if (!wf) return;
			wf.round = 2;
			wf.reworkCount = 1;
			markDirty();
		});

		// Worker resolves conflict.ts in working tree (zero git commands needed!).
		writeFileSync(join(wtC.path, "conflict.ts"), "export const line = 'merged-both';\n", "utf8");
		expect(wt.findUnresolvedMergeConflicts(wtC.path).unresolvedFiles).toEqual([]);
		expect(wt.listStepChangedFilesForWriteScope(wtC.path)).toEqual(["conflict.ts"]);

		// Host completes merge commit via checkpointSharedWorktreeForStep on deliver.
		const warnings: string[] = [];
		checkpointSharedWorktreeForStep({
			host: {
				worktreeOf: (id) => runtime.worktreeOf(id),
				onWarning: (m) => warnings.push(m),
				paths: runtime.paths,
			},
			worktreeId: "wf-c",
			workflowId: "wf-c",
			workflowNodeId: "work",
			workflowNodeKind: "work",
			taskId: "t-wf-c-r2",
			senderName: "w1",
			readOnly: false,
		});
		expect(warnings).toEqual([]);
		expect(wt.pendingGitState(wtC.path)).toBeUndefined();

		// baseSync conflictPending is cleared and round 2 checks are fresh (afterRound < round).
		const afterResolve = ownWorkflow(readWorkflowLedger(runtime.paths), "wf-c");
		expect(afterResolve?.baseSync?.conflictPending).toBeUndefined();
		expect(afterResolve?.baseSync?.afterRound).toBe(1);
		const snapAfter = serializeLiveWorkflowForJson(afterResolve!, { now: Date.now() });
		expect(snapAfter.baseSync?.checksStale).toBe(false);

		// Final squash merge onto main lands cleanly with resolved content and preserves upstream-only.ts!
		const merged = wt.mergeWorktree(wtC);
		expect(merged.ok, merged.reason).toBe(true);
		expect(readFileSync(join(dir, "conflict.ts"), "utf8").trim()).toBe("export const line = 'merged-both';");
		expect(readFileSync(join(dir, "upstream-only.ts"), "utf8").trim()).toBe("export const u = 99;");
	});

	it("explicit worktree commit completing a pending sync merge refreshes baseSync like deliver (clears conflictPending and marks round checks fresh)", () => {
		const dir = freshRepo("wf-commit-merge-basesync");
		commitFile(dir, "conflict.ts", "export const line = 'base';\n", "base conflict file");
		const runtime = createBootstrappedRuntime(dir);

		const wfId = "wf-commit";
		const wtCommit = wt.createWorktree({ root: dir, taskId: wfId, assigner: "boss" });
		commitFile(wtCommit.path, "conflict.ts", "export const line = 'from-wf';\n", "wf edit");
		seedWorkflow(dir, makeWorkflowRecord({ id: wfId, owner: "boss", ownerDepartment: "" }));
		commitFile(dir, "conflict.ts", "export const line = 'from-main';\n", "main edit");

		const kept = runtime.syncWorktree(wfId, { onConflict: "keep" });
		expect(kept.conflictKept, `sync should keep the conflict: ${kept.message}`).toBe(true);
		const pending = ownWorkflow(readWorkflowLedger(runtime.paths), wfId);
		expect(pending?.baseSync?.conflictPending).toBe(true);
		expect(serializeLiveWorkflowForJson(pending!, { now: Date.now() }).baseSync?.checksStale).toBe(true);

		writeFileSync(join(wtCommit.path, "conflict.ts"), "export const line = 'resolved';\n", "utf8");
		const committed = runtime.commitWorktree(wfId, "resolve sync conflict");
		expect(committed.ok, committed.message).toBe(true);
		expect(committed.mergeCompleted).toBe(true);
		expect(wt.pendingGitState(wtCommit.path)).toBeUndefined();

		const after = ownWorkflow(readWorkflowLedger(runtime.paths), wfId);
		expect(after?.baseSync?.conflictPending, "an explicit merge-completing commit must clear conflictPending").toBeUndefined();
		expect(after?.baseSync?.conflicting).toBeUndefined();
		expect(after?.baseSync?.afterRound, "the merge landed inside round 1, so round 1 checks are fresh").toBe(0);
		expect(after?.baseSync?.commit, "baseSync must point at the merge completion commit").toBe(committed.fullCommit?.slice(0, 8));
		expect(serializeLiveWorkflowForJson(after!, { now: Date.now() }).baseSync?.checksStale).toBe(false);
	});

	it("isolates conflicts in batch sync and enforces Boss/Manager isomorphic authorization", async () => {
		const dir = freshRepo("wf-sync-batch-authz");
		commitFile(dir, "doc.md", "v1\n", "base doc");
		const runtime = createBootstrappedRuntime(dir);
		const bossWorktree = createWorktreeTool(() => runtime);

		// Boss direct workflows: wf-clean (clean sync) and wf-dirty-conflict (conflicts with main).
		const wtClean = wt.createWorktree({ root: dir, taskId: "wf-clean", assigner: "boss" });
		commitFile(wtClean.path, "clean-only.ts", "export const ok = 1;\n", "wf-clean work");
		seedWorkflow(dir, makeWorkflowRecord({ id: "wf-clean", owner: "boss", ownerDepartment: "" }));

		const wtBad = wt.createWorktree({ root: dir, taskId: "wf-bad", assigner: "boss" });
		commitFile(wtBad.path, "doc.md", "from wf-bad\n", "wf-bad edit");
		seedWorkflow(dir, makeWorkflowRecord({ id: "wf-bad", owner: "boss", ownerDepartment: "" }));

		// Department eng main branch + eng workflow wf-eng.
		const deptId = wt.departmentWorktreeId("eng");
		const deptWt = wt.createWorktree({
			root: dir,
			taskId: deptId,
			kind: "department",
			department: "eng",
			owner: "m1",
			assigner: "boss",
		});
		const wtEng = wt.createWorktree({
			root: dir,
			baseDir: deptWt.path,
			parentTaskId: deptId,
			taskId: "wf-eng",
			department: "eng",
			assigner: "m1",
		});
		commitFile(wtEng.path, "eng-feat.ts", "export const eng = 1;\n", "wf-eng work");
		seedWorkflow(dir, makeWorkflowRecord({ id: "wf-eng", owner: "m1", ownerDepartment: "eng", contributors: ["w2"] }));

		// Advance main (conflicts with wf-bad, clean for wf-clean) and advance dept-eng (clean for wf-eng).
		commitFile(dir, "doc.md", "from main\n", "main doc update");
		commitFile(deptWt.path, "dept-api.ts", "export const api = 2;\n", "dept-eng api update");

		// Reject onConflict="keep" and abort=true on batch ids.
		const badBatchKeep = await bossWorktree.execute(
			"b1",
			{ action: "sync", ids: ["wf-clean", "wf-bad"], onConflict: "keep" },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(badBatchKeep.isError).toBe(true);
		const badBatchAbort = await bossWorktree.execute(
			"b2",
			{ action: "sync", ids: ["wf-clean", "wf-bad"], abort: true },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(badBatchAbort.isError).toBe(true);

		// Batch sync succeeds on wf-clean and cleanly aborts conflict on wf-bad.
		const batchRes = await bossWorktree.execute(
			"b3",
			{ action: "sync", ids: ["wf-clean", "wf-bad"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(batchRes.isError).toBe(true);
		expect(contentText(batchRes)).toContain("SYNCED wf-clean");
		expect(contentText(batchRes)).toContain("CONFLICT wf-bad");
		expect(readFileSync(join(wtClean.path, "doc.md"), "utf8").trim()).toBe("from main");
		expect(wt.pendingGitState(wtBad.path)).toBeUndefined();

		// Boss cannot skip sitting manager m1 to sync wf-eng without overrideManager: true.
		const skipBlocked = await bossWorktree.execute("b4", { action: "sync", id: "wf-eng" }, undefined, undefined, TOOL_CTX);
		expect(skipBlocked.isError).toBe(true);
		expect(contentText(skipBlocked)).toContain("sitting manager m1");

		// Manager m1 CAN sync wf-eng via member_rpc, and is REFUSED on Boss's wf-clean!
		const m1 = runtime.reload().members.m1!;
		const m1Tool = createMemberWorktreeTool(
			m1.generation ?? 1,
			"manager",
			() => true,
			async (payload) => runtime.handleMemberRpc(m1.name, payload),
		);
		const m1RefusedBoss = await m1Tool.execute("m1", { action: "sync", id: "wf-clean" }, undefined, undefined, TOOL_CTX);
		expect(m1RefusedBoss.isError).toBe(true);
		expect(contentText(m1RefusedBoss)).toContain("Refused");

		const m1SyncOwnWf = await m1Tool.execute("m2", { action: "sync", id: "wf-eng" }, undefined, undefined, TOOL_CTX);
		expect(m1SyncOwnWf.isError, contentText(m1SyncOwnWf)).toBeFalsy();
		expect(readFileSync(join(wtEng.path, "dept-api.ts"), "utf8").trim()).toBe("export const api = 2;");

		// Manager m1 batch sync also works on own dept wf-* and rejects Boss's wf-clean.
		const m1Batch = await m1Tool.execute(
			"m3",
			{ action: "sync", ids: ["wf-eng", "wf-clean"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(m1Batch.isError).toBe(true);
		expect(contentText(m1Batch)).toContain("UP-TO-DATE wf-eng");
		expect(contentText(m1Batch)).toContain("FAILED wf-clean");

		// Boss WITH overrideManager: true can sync dept-eng / wf-eng if needed.
		const bossOverride = await bossWorktree.execute(
			"b5",
			{ action: "sync", id: "wf-eng", overrideManager: true },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(bossOverride.isError, contentText(bossOverride)).toBeFalsy();
		expect(contentText(bossOverride)).toContain("already contains all the latest commits");

		// Direct RPC check: manager omitting id still syncs own dept-* worktree against root main.
		const deptSyncEvent: WorktreeEvent = {
			kind: "worktree",
			requestId: "req-dept-sync",
			generation: m1.generation ?? 1,
			action: "sync",
		};
		const deptRpcReply = await runtime.handleMemberRpc(m1.name, deptSyncEvent);
		expect(deptRpcReply.ok, deptRpcReply.text).toBe(true);
		expect(readFileSync(join(deptWt.path, "doc.md"), "utf8").trim()).toBe("from main");
	});

	it("enforces conflict-marker refusal and merge-safe writeScope on live member deliver, then auto-completes MERGE_HEAD", async () => {
		const dir = freshRepo("wf-sync-deliver");
		commitFile(dir, "conflict.ts", "export const v = 'base';\n", "base");
		const runtime = createBootstrappedRuntime(dir);
		const bossWorktree = createWorktreeTool(() => runtime);

		const wtD = wt.createWorktree({ root: dir, taskId: "wf-d", assigner: "boss" });
		commitFile(wtD.path, "conflict.ts", "export const v = 'wf-d';\n", "wf-d edit");
		seedWorkflow(dir, makeWorkflowRecord({ id: "wf-d", owner: "boss", ownerDepartment: "" }));

		// Advance main with both a conflict on conflict.ts and an unrelated file outside writeScope.
		commitFile(dir, "conflict.ts", "export const v = 'main';\n", "main conflict edit");
		commitFile(dir, "unrelated-from-main.ts", "export const extra = 1;\n", "main unrelated file");

		const kept = await bossWorktree.execute(
			"d1",
			{ action: "sync", id: "wf-d", onConflict: "keep" },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(kept.isError).toBe(true);
		expect(wt.pendingGitState(wtD.path)?.kind).toBe("merge");

		// Seed an active round-2 rework task assigned to w1 with strict writeScope: ["conflict.ts"].
		const taskId = "t-wf-d-resolve";
		const w1 = runtime.reload().members.w1!;
		const now = Date.now();
		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			const wf = ownWorkflow(ledger, "wf-d");
			if (!wf) return;
			wf.round = 2;
			wf.reworkCount = 1;
			wf.status = "running";
			wf.nodes = {
				resolve: {
					id: "resolve",
					kind: "agent",
					target: "w1",
					assignedMember: "w1",
					taskId,
					pipe: "summary",
					state: "running",
					activations: 1,
					updatedAt: now,
				},
			};
			wf.nodeOrder = ["resolve"];
			wf.entryNodes = ["resolve"];
			wf.outputNodes = ["resolve"];
			wf.edges = [];
			wf.edgeStates = {};
			markDirty();
		});
		const store = new TaskStore(runtime.paths);
		store.mutate((tasks, markDirty) => {
			tasks.set(taskId, {
				taskId,
				target: "w1",
				generation: w1.generation ?? 1,
				assigner: "boss",
				assignerLabel: "boss",
				reportPath: join(runtime.paths.members, w1.name, `${taskId}.md`),
				state: "active",
				text: "Resolve conflict.ts after base sync",
				workflowId: "wf-d",
				workflowNodeId: "resolve",
				workflowNodeKind: "work",
				worktreeId: "wf-d",
				worktreeStartCommit: wt.headCommitOf(wtD.path),
				brief: { writeScope: ["conflict.ts"] },
				createdAt: now,
			});
			markDirty();
		});

		// 1) Delivering before resolving conflict markers is refused fail-closed.
		const refusedDeliver = await runtime.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "del-1",
			generation: w1.generation ?? 1,
			taskId,
			fields: { summary: "Attempted deliver with unresolved markers" },
			body: "Still has conflict markers",
		});
		expect(refusedDeliver.ok).toBe(false);
		expect(refusedDeliver.text).toContain("unresolved sync merge conflict markers");
		expect(refusedDeliver.text).toContain("conflict.ts");
		expect(wt.pendingGitState(wtD.path)?.kind).toBe("merge");

		// 2) Resolve conflict.ts; unrelated-from-main.ts MUST NOT trip writeScope: ["conflict.ts"], and Host completes MERGE_HEAD!
		writeFileSync(join(wtD.path, "conflict.ts"), "export const v = 'resolved';\n", "utf8");
		const acceptedDeliver = await runtime.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "del-2",
			generation: w1.generation ?? 1,
			taskId,
			fields: { summary: "Resolved sync conflict in conflict.ts" },
			body: "Resolved conflict markers and combined changes.",
		});
		expect(acceptedDeliver.ok, acceptedDeliver.text).toBe(true);
		expect(wt.pendingGitState(wtD.path)).toBeUndefined();
		expect(ownWorkflow(readWorkflowLedger(runtime.paths), "wf-d")?.baseSync?.conflictPending).toBeUndefined();
		expect(readFileSync(join(wtD.path, "conflict.ts"), "utf8").trim()).toBe("export const v = 'resolved';");
		expect(readFileSync(join(wtD.path, "unrelated-from-main.ts"), "utf8").trim()).toBe("export const extra = 1;");
	});
});
