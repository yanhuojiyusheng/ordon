import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { memberDeliverableFile, ordonPaths } from "../../src/project/paths.js";
import { MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX, readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createGetWfTool } from "../../src/tools/boss/get-wf.js";
import { createMemberGetWfTool } from "../../src/tools/member/get-wf.js";
import { appendWorkflowHistory, mutateWorkflowLedger } from "../../src/workflow/graph-store.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { appendTaskHistory } from "../../src/workflow/task-history.js";
import { writeTaskLedger } from "../../src/workflow/task-store.js";
import { recordTaskVerification } from "../../src/workflow/verification-store.js";
import { formatPoolHeldBySummary, type GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.js";
import { computeWorktreeContentFingerprint, probeWorktreeCleanState } from "../../src/workflow/worktree-fingerprint.js";
import { createWorktree } from "../../src/workflow/worktree.js";
import { copyTemplateRepoInto } from "../helpers/fixture.ts";

const tempDirs: string[] = [];
const runtimes: OrdonRuntime[] = [];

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
	const dir = mkdtempSync(join(tmpdir(), "ordon-getwf-dataplane-"));
	tempDirs.push(dir);
	copyTemplateRepoInto(dir, {
		branch: "master",
		files: { "shared.txt": ["line-1", "line-2", "line-3", ""].join("\n") },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
	return dir;
}

function createRuntime(dir: string): OrdonRuntime {
	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
	});
	runtimes.push(rt);
	return rt;
}

function fakeCtx(): ExtensionToolContext {
	return {} as ExtensionToolContext;
}

describe("get_wf codemode read-only data plane (wfIds + include: deliverables, diff, integration)", () => {
	it("combines deliverables, diff/drift, and ordered merge-tree integration preview in one Boss get_wf JSON call", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "alice" });
		const wtB = createWorktree({ root: dir, taskId: "wf-b", owner: "alice" });
		const wtC = createWorktree({ root: dir, taskId: "wf-conflict", owner: "alice" });

		writeFileSync(join(wtA.path, "a.txt"), "from-A\n");
		writeFileSync(join(wtA.path, "shared.txt"), ["line-1", "edited-by-A", "line-3", ""].join("\n"));
		git(wtA.path, ["add", "."]);
		git(wtA.path, ["commit", "-m", "wf-a"]);

		writeFileSync(join(wtB.path, "b.txt"), "from-B\n");
		git(wtB.path, ["add", "."]);
		git(wtB.path, ["commit", "-m", "wf-b"]);

		writeFileSync(join(wtC.path, "shared.txt"), ["line-1", "edited-by-C", "line-3", ""].join("\n"));
		git(wtC.path, ["add", "."]);
		git(wtC.path, ["commit", "-m", "wf-conflict"]);

		const delivPathA = memberDeliverableFile(paths, "alice", "t-a", 1, 1, team.members.alice?.sessionFile);
		mkdirSync(dirname(delivPathA), { recursive: true });
		writeFileSync(delivPathA, "# Deliverable A\n\n## Risks\n- Watch shared.txt merge order\n");

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			for (const [id, status, delivPath] of [
				["wf-a", "awaiting_settlement", delivPathA],
				["wf-b", "awaiting_settlement", undefined],
				["wf-conflict", "awaiting_settlement", undefined],
			] as const) {
				ledger.workflows[id] = {
					version: 3,
					id,
					owner: "boss",
					ownerDepartment: "",
					round: 1,
					reworkCount: 0,
					worktreeId: id,
					contributors: ["alice"],
					entryNodes: ["work"],
					outputNodes: ["work"],
					status,
					nodes: {
						work: {
							id: "work",
							kind: "agent",
							target: "alice",
							goal: `Goal for ${id}`,
							state: "done",
							outputSummary: `Done ${id}`,
							...(delivPath ? { outputPath: delivPath } : {}),
							deliverableBrief: {
								summary: `Done ${id}`,
								...(id === "wf-a" ? { risks: ["Watch shared.txt merge order"] } : {}),
							},
							pipe: "summary",
							activations: 1,
							updatedAt: now,
						},
					},
					nodeOrder: ["work"],
					edges: [],
					edgeStates: Object.create(null),
					edgeSeq: 0,
					activitySeq: 1,
					createdAt: now,
					roundStartedAt: now,
					updatedAt: now,
				};
			}
			markDirty();
		});

		const rt = createRuntime(dir);
		const getWfTool = createGetWfTool(() => rt);

		// 1) Single-call ready dossier with deliverables + diff + integration
		const readyRes = await getWfTool.execute(
			"gw-ready",
			{
				section: "ready",
				format: "json",
				include: ["deliverables", "diff", "integration"],
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(readyRes.isError).toBeFalsy();
		const snap = readyRes.structuredContent as unknown as GetWfJsonSnapshot;
		expect(snap.section).toBe("ready");
		expect(snap.workflows).toHaveLength(3);
		expect(snap.integration?.verdict).toBe("conflict");
		expect(snap.integration?.cleanOrder).toEqual(["wf-a", "wf-b"]);
		expect(snap.integration?.heldBack).toEqual(["wf-conflict"]);

		const wfA = snap.workflows!.find((w) => w.id === "wf-a")!;
		expect(wfA.output?.risks).toEqual(["Watch shared.txt merge order"]);
		expect("body" in (wfA.output ?? {})).toBe(false);
		expect(wfA.nodes?.[0]?.deliverableBody).toContain("# Deliverable A");
		expect(wfA.settlement?.diff?.files).toBe(2);
		expect(wfA.integration?.status).toBe("clean");

		// 2) Ordered batch lookup via wfIds (clean subset in explicit order)
		const batchRes = await getWfTool.execute(
			"gw-batch",
			{
				wfIds: ["wf-b", "wf-a"],
				format: "json",
				include: ["diff", "integration"],
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(batchRes.isError).toBeFalsy();
		const batchSnap = batchRes.structuredContent as unknown as GetWfJsonSnapshot;
		expect(batchSnap.section).toBe("batch");
		expect(batchSnap.workflows?.map((w) => w.id)).toEqual(["wf-b", "wf-a"]);
		expect(batchSnap.integration?.verdict).toBe("clean");
		expect(batchSnap.integration?.sequence).toEqual(["wf-b", "wf-a"]);
		expect(batchSnap.integration?.cleanOrder).toEqual(["wf-b", "wf-a"]);

		// 3) Reject combining wfId and wfIds; plain wfIds reports partial missing, while include=["integration"] fails closed
		const badCombine = await getWfTool.execute(
			"gw-bad",
			{ wfId: "wf-a", wfIds: ["wf-b"], format: "json" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(badCombine.isError).toBe(true);

		const partialMissing = await getWfTool.execute(
			"gw-miss-partial",
			{ wfIds: ["wf-a", "wf-does-not-exist"], format: "json" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(partialMissing.isError).toBeFalsy();
		const partialSnap = partialMissing.structuredContent as unknown as GetWfJsonSnapshot;
		expect(partialSnap.section).toBe("batch");
		expect(partialSnap.workflows?.map((w) => w.id)).toEqual(["wf-a"]);
		expect(partialSnap.missing).toEqual([{ id: "wf-does-not-exist", code: "NOT_FOUND" }]);

		const strictIntegrationMissing = await getWfTool.execute(
			"gw-miss-strict",
			{ wfIds: ["wf-a", "wf-does-not-exist"], format: "json", include: ["integration"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(strictIntegrationMissing.isError).toBe(true);
	});

	it("supports diff on running workflows and manager disk-side Rack batch lookup with integration preview against department branch", () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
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
		const wfBoss = createWorktree({ root: dir, taskId: "wf-boss-only", owner: "boss_w" });

		writeFileSync(join(wfEng1.path, "eng1.txt"), "one\n");
		git(wfEng1.path, ["add", "."]);
		git(wfEng1.path, ["commit", "-m", "eng-1"]);

		writeFileSync(join(wfEng2.path, "eng2.txt"), "two\n");
		git(wfEng2.path, ["add", "."]);
		git(wfEng2.path, ["commit", "-m", "eng-2"]);

		writeFileSync(join(wfBoss.path, "boss.txt"), "secret\n");
		git(wfBoss.path, ["add", "."]);
		git(wfBoss.path, ["commit", "-m", "boss"]);

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			for (const [id, owner, ownerDept, status] of [
				["wf-eng-1", "m1", "eng", "running"],
				["wf-eng-2", "m1", "eng", "awaiting_settlement"],
				["wf-boss-only", "boss", "", "awaiting_settlement"],
			] as const) {
				ledger.workflows[id] = {
					version: 3,
					id,
					owner,
					ownerDepartment: ownerDept,
					round: 1,
					reworkCount: 0,
					worktreeId: id,
					contributors: [ownerDept ? "w1" : "boss_w"],
					entryNodes: ["work"],
					outputNodes: ["work"],
					status,
					nodes: {
						work: {
							id: "work",
							kind: "agent",
							target: ownerDept ? "w1" : "boss_w",
							goal: `Work ${id}`,
							state: status === "running" ? "running" : "done",
							pipe: "summary",
							activations: 1,
							updatedAt: now,
						},
					},
					nodeOrder: ["work"],
					edges: [],
					edgeStates: Object.create(null),
					edgeSeq: 0,
					activitySeq: 1,
					createdAt: now,
					roundStartedAt: now,
					updatedAt: now,
				};
			}
			markDirty();
		});

		// Manager disk-side Rack query: wf-eng-1 (running!) + wf-eng-2 with diff + integration against dept-eng
		const raw = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			undefined,
			1,
			"all",
			undefined,
			undefined,
			"json",
			["diff", "integration"],
			["wf-eng-1", "wf-eng-2"],
		);
		const snap = JSON.parse(raw) as GetWfJsonSnapshot;
		expect(snap.section).toBe("batch");
		expect(snap.workflows?.map((w) => w.id)).toEqual(["wf-eng-1", "wf-eng-2"]);
		// Even the `running` workflow gets diff stats when include=["diff"] is requested!
		expect(snap.workflows?.[0]?.settlement?.diff?.files).toBe(1);
		expect(snap.workflows?.[0]?.integration?.status).toBe("clean");
		expect(snap.integration?.verdict).toBe("clean");
		expect(snap.integration?.mode).toBe("no-ff");
		expect(snap.integration?.baseBranch).toBe(deptWt!.branch);
		expect(snap.integration?.cleanOrder).toEqual(["wf-eng-1", "wf-eng-2"]);

		// Manager cannot inspect Boss's out-of-scope workflow via wfIds:
		// plain read reports OUT_OF_SCOPE in `missing`; include=["integration"] stays strict fail-closed.
		const deniedPartial = JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				"m1",
				"manager",
				undefined,
				1,
				"all",
				undefined,
				undefined,
				"json",
				["diff"],
				["wf-eng-1", "wf-boss-only"],
			),
		) as GetWfJsonSnapshot;
		expect(deniedPartial.workflows?.map((w) => w.id)).toEqual(["wf-eng-1"]);
		expect(deniedPartial.missing).toEqual([{ id: "wf-boss-only", code: "OUT_OF_SCOPE" }]);

		const deniedStrict = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			undefined,
			1,
			"all",
			undefined,
			undefined,
			"json",
			["integration"],
			["wf-eng-1", "wf-boss-only"],
		);
		expect(deniedStrict).toContain("Workflow not found:");
		expect(deniedStrict).toContain("outside your visibility scope");
	});

	it("resolves archived workflows + deliverables uniformly across single wfId and batch wfIds on Host and Rack", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", role: "manager", department: "eng" },
			{ name: "ning", role: "explorer", department: "eng" },
			{ name: "other", role: "worker", department: "ops" },
		]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const deptInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
		expect(deptInit.ok).toBe(true);
		const deptWt = deptInit.ok ? deptInit.record! : undefined;

		// Live write workflow in eng
		const wtLive = createWorktree({
			root: dir,
			taskId: "wf-live-1",
			owner: "m1",
			department: "eng",
			baseDir: deptWt!.path,
		});
		writeFileSync(join(wtLive.path, "live.txt"), "live change\n");
		git(wtLive.path, ["add", "."]);
		git(wtLive.path, ["commit", "-m", "live"]);

		// Immutable on-disk deliverable for an auto-archived read-only workflow executed by `ning`
		const delivDir = join(paths.members, "ning", "deliverables");
		mkdirSync(delivDir, { recursive: true });
		const archivedDelivPath = join(delivDir, "t-ro-1.v1.md");
		writeFileSync(
			archivedDelivPath,
			"# Deliverable: t-ro-1 (v1)\n\n## Summary\nRead-only audit finished.\n\n## Risks\n- Legacy fallback path still active\n",
		);

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-live-1"] = {
				version: 3,
				id: "wf-live-1",
				name: "Live Write",
				owner: "m1",
				ownerDepartment: "eng",
				round: 1,
				reworkCount: 0,
				worktreeId: "wf-live-1",
				contributors: ["m1"],
				entryNodes: ["work"],
				outputNodes: ["work"],
				status: "awaiting_settlement",
				nodes: {
					work: {
						id: "work",
						kind: "agent",
						target: "m1",
						goal: "Write live.txt",
						state: "done",
						pipe: "summary",
						activations: 1,
						updatedAt: now,
					},
				},
				nodeOrder: ["work"],
				edges: [],
				edgeStates: Object.create(null),
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now,
				roundStartedAt: now,
				updatedAt: now,
			};
			markDirty();
		});

		appendWorkflowHistory(paths, {
			version: 3,
			id: "wf-arch-ro",
			name: "Read-only Recon",
			owner: "m1",
			ownerDepartment: "eng",
			round: 1,
			reworkCount: 0,
			contributors: ["ning"],
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: now - 5_000,
			finishedAt: now - 1_000,
			nodeSummary: [
				{
					id: "recon",
					kind: "agent",
					state: "done",
					assignedMember: "ning",
					taskId: "t-ro-1",
					activations: 1,
					outputSummary: "Read-only audit finished.",
					outputPath: archivedDelivPath,
					risksCount: 1,
					deliverableBrief: {
						summary: "Read-only audit finished.",
						risks: ["Legacy fallback path still active"],
					},
				},
			],
			topology: {
				entryNodes: ["recon"],
				outputNodes: ["recon"],
				nodes: { recon: { target: "ning", readOnly: true } },
				edges: [],
			},
		});

		const getWfTool = createGetWfTool(() => rt);

		// 1) Boss Host JSON batch: live + archived + missing with deliverables -> partial success & archived deliverables loaded!
		const bossBatchRes = await getWfTool.execute(
			"gw-arch-batch",
			{
				wfIds: ["wf-arch-ro", "wf-live-1", "wf-pruned"],
				format: "json",
				include: ["deliverables"],
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(bossBatchRes.isError).toBeFalsy();
		const bossBatch = bossBatchRes.structuredContent as unknown as GetWfJsonSnapshot;
		expect(bossBatch.section).toBe("batch");
		expect(bossBatch.workflows?.map((w) => w.id)).toEqual(["wf-arch-ro", "wf-live-1"]);
		expect(bossBatch.missing).toEqual([{ id: "wf-pruned", code: "NOT_FOUND" }]);
		const archWf = bossBatch.workflows![0]!;
		expect(archWf.archived).toBe(true);
		expect(archWf.status).toBe("completed");
		expect(archWf.output?.summary).toBe("Read-only audit finished.");
		expect(archWf.output?.risks).toEqual(["Legacy fallback path still active"]);
		expect("body" in (archWf.output ?? {})).toBe(false);
		expect(archWf.nodes?.[0]?.deliverableBody).toContain("# Deliverable: t-ro-1 (v1)");
		expect(archWf.nodes?.[0]?.deliverableBody).toContain("Legacy fallback path still active");

		// 2) Boss Host Text batch: renders live + archived + [DELIVERABLES] + [MISSING]
		const bossTextBatch = rt.getWfText("boss", {
			wfIds: ["wf-arch-ro", "wf-live-1", "wf-pruned"],
			include: ["deliverables"],
		});
		expect(bossTextBatch).toContain("[WF wf-arch-ro");
		expect(bossTextBatch).toContain("completed (archived)");
		expect(bossTextBatch).toContain("[DELIVERABLES]");
		expect(bossTextBatch).toContain("--- [wf-arch-ro/recon] ---");
		expect(bossTextBatch).toContain("[MISSING]");
		expect(bossTextBatch).toContain("wf-pruned  [NOT_FOUND]");

		// 3) Mixing valid archived + live (with real worktree) with include=["integration"] succeeds and reports exact included/skipped
		const bossIntRes = await getWfTool.execute(
			"gw-arch-int",
			{ wfIds: ["wf-arch-ro", "wf-live-1"], format: "json", include: ["integration"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(bossIntRes.isError).toBeFalsy();
		const bossInt = bossIntRes.structuredContent as unknown as GetWfJsonSnapshot;
		expect(bossInt.workflows?.map((w) => w.id)).toEqual(["wf-arch-ro", "wf-live-1"]);
		expect(bossInt.missing).toBeUndefined();
		expect(bossInt.integration?.verdict).toBe("clean");
		expect(bossInt.integration?.included).toEqual(["wf-live-1"]);
		expect(bossInt.integration?.skipped).toEqual([{ id: "wf-arch-ro", reason: "archived" }]);

		// 3b) Mixing real integrable worktree + archived + missing-worktree + no-worktree reports exact included vs skipped in both JSON and text,
		// and an all-skipped query reports verdict="none" with included=[].
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-wt-gone"] = {
				version: 3,
				id: "wf-wt-gone",
				name: "Live wf with missing worktree",
				owner: "boss",
				ownerDepartment: "",
				contributors: ["w1"],
				status: "awaiting_settlement",
				round: 1,
				reworkCount: 0,
				worktreeId: "wf-wt-gone",
				createdAt: now - 3_000,
				roundStartedAt: now - 3_000,
				updatedAt: now - 1_000,
				entryNodes: ["step"],
				outputNodes: ["step"],
				nodeOrder: ["step"],
				nodes: {
					step: {
						id: "step",
						kind: "agent",
						target: "w1",
						goal: "Write gone.txt",
						pipe: "none",
						state: "done",
						activations: 1,
						updatedAt: now - 1_000,
					},
				},
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 0,
			};
			ledger.workflows["wf-no-wt"] = {
				version: 3,
				id: "wf-no-wt",
				name: "Live read-only wf without worktree",
				owner: "boss",
				ownerDepartment: "",
				contributors: [],
				status: "running",
				round: 1,
				reworkCount: 0,
				createdAt: now - 3_000,
				roundStartedAt: now - 3_000,
				updatedAt: now - 1_000,
				entryNodes: ["step"],
				outputNodes: ["step"],
				nodeOrder: ["step"],
				nodes: {
					step: {
						id: "step",
						kind: "agent",
						target: "w1",
						goal: "Read-only inspection",
						pipe: "none",
						state: "running",
						activations: 1,
						updatedAt: now - 1_000,
					},
				},
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 0,
			};
			markDirty();
		});

		const mixedCovRes = await getWfTool.execute(
			"gw-mixed-cov",
			{ wfIds: ["wf-live-1", "wf-arch-ro", "wf-wt-gone", "wf-no-wt"], format: "json", include: ["integration"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(mixedCovRes.isError).toBeFalsy();
		const mixedCov = mixedCovRes.structuredContent as unknown as GetWfJsonSnapshot;
		expect(mixedCov.integration?.verdict).toBe("clean");
		expect(mixedCov.integration?.included).toEqual(["wf-live-1"]);
		expect(mixedCov.integration?.skipped).toEqual([
			{ id: "wf-arch-ro", reason: "archived" },
			{ id: "wf-wt-gone", reason: "worktree_missing" },
			{ id: "wf-no-wt", reason: "no_worktree" },
		]);

		const mixedCovText = rt.getWfText("boss", {
			wfIds: ["wf-live-1", "wf-arch-ro", "wf-wt-gone", "wf-no-wt"],
			include: ["integration"],
		});
		expect(mixedCovText).toContain(
			"Coverage: included wf-live-1 · skipped wf-arch-ro (archived), wf-wt-gone (worktree_missing), wf-no-wt (no_worktree)",
		);

		const allSkippedRes = await getWfTool.execute(
			"gw-all-skipped",
			{ wfIds: ["wf-arch-ro", "wf-no-wt"], format: "json", include: ["integration"] },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(allSkippedRes.isError).toBeFalsy();
		const allSkipped = allSkippedRes.structuredContent as unknown as GetWfJsonSnapshot;
		expect(allSkipped.integration?.verdict).toBe("none");
		expect(allSkipped.integration?.included).toEqual([]);
		expect(allSkipped.integration?.skipped).toEqual([
			{ id: "wf-arch-ro", reason: "archived" },
			{ id: "wf-no-wt", reason: "no_worktree" },
		]);

		// 4) Rack disk-side owning manager (`m1`) can view archived workflow via both wfId and wfIds + deliverables
		const mgrBatch = JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				"m1",
				"manager",
				undefined,
				1,
				"all",
				undefined,
				undefined,
				"json",
				["deliverables"],
				["wf-arch-ro"],
			),
		) as GetWfJsonSnapshot;
		expect(mgrBatch.workflows?.map((w) => w.id)).toEqual(["wf-arch-ro"]);
		expect(mgrBatch.workflows?.[0]?.output?.risks).toEqual(["Legacy fallback path still active"]);
		expect("body" in (mgrBatch.workflows?.[0]?.output ?? {})).toBe(false);
		expect(mgrBatch.workflows?.[0]?.nodes?.[0]?.deliverableBody).toContain("Read-only audit finished.");

		const mgrTextSingle = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			"wf-arch-ro",
			1,
			"all",
			undefined,
			undefined,
			"text",
			["deliverables"],
		);
		expect(mgrTextSingle).toContain("completed (archived)");
		expect(mgrTextSingle).toContain("[DELIVERABLES]");

		// 5) Non-owner member (`other` in ops) sees OUT_OF_SCOPE on plain batch, fail-closed on single wfId
		const otherBatch = JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				"other",
				"worker",
				undefined,
				1,
				"all",
				undefined,
				undefined,
				"json",
				undefined,
				["wf-arch-ro"],
			),
		) as GetWfJsonSnapshot;
		expect(otherBatch.workflows).toEqual([]);
		expect(otherBatch.missing).toEqual([{ id: "wf-arch-ro", code: "OUT_OF_SCOPE" }]);

		const otherSingle = readMemberTasksFromDisk(
			paths.root,
			"other",
			"worker",
			"wf-arch-ro",
			1,
			"all",
			undefined,
			undefined,
			"json",
		);
		expect(otherSingle).toContain("outside your visibility scope");
	});

	it("clean-worktree probe/fingerprint fast-path and settlement cache stay bit-for-bit accurate and invalidate immediately on edits, commits, or base drift", () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const wt = createWorktree({ root: dir, taskId: "wf-cache", owner: "w1" });
		writeFileSync(join(wt.path, "feat.ts"), "export const v = 1;\n", "utf8");
		git(wt.path, ["add", "feat.ts"]);
		git(wt.path, ["commit", "-m", "feat v1"]);

		// 1) Clean probe + fast-path fingerprint matches fallback path and detects dirty edits/untracked files immediately.
		const probeClean = probeWorktreeCleanState(wt.path);
		expect(probeClean?.clean).toBe(true);
		expect(probeClean?.headSha).toBe(git(wt.path, ["rev-parse", "HEAD"]));
		const fpAuto = computeWorktreeContentFingerprint(wt.path);
		const fpHint = computeWorktreeContentFingerprint(wt.path, { headSha: probeClean!.headSha, clean: true });
		expect(fpAuto).toBeDefined();
		expect(fpHint).toBe(fpAuto);

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-cache"] = {
				version: 3,
				id: "wf-cache",
				name: "Cache test",
				owner: "boss",
				ownerDepartment: "",
				contributors: ["w1"],
				status: "awaiting_settlement",
				round: 1,
				reworkCount: 0,
				worktreeId: "wf-cache",
				createdAt: now - 5_000,
				roundStartedAt: now - 5_000,
				updatedAt: now - 1_000,
				entryNodes: ["step"],
				outputNodes: ["step"],
				nodeOrder: ["step"],
				nodes: {
					step: {
						id: "step",
						kind: "agent",
						target: "w1",
						goal: "Implement feat.ts",
						pipe: "none",
						state: "done",
						activations: 1,
						updatedAt: now - 1_000,
					},
				},
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 0,
			};
			markDirty();
		});

		const rt = createRuntime(dir);
		// Warm the clean settlement cache (call 1 + call 2 must match identically).
		const snap1 = JSON.parse(rt.getWfText("boss", { section: "ready", format: "json" })) as GetWfJsonSnapshot;
		const snap2 = JSON.parse(rt.getWfText("boss", { section: "ready", format: "json" })) as GetWfJsonSnapshot;
		expect(snap1.workflows?.[0]?.settlement?.diff).toEqual({
			provenance: "observed",
			files: 1,
			added: 1,
			deleted: 0,
			touchedFiles: ["feat.ts"],
		});
		expect(snap2.workflows?.[0]?.settlement?.diff).toEqual(snap1.workflows?.[0]?.settlement?.diff);
		expect(snap2.workflows?.[0]?.settlement?.drift?.aheadCommits).toBe(0);

		// 2) Uncommitted edit in worktree -> bypasses clean cache immediately and updates diff & fingerprint.
		writeFileSync(join(wt.path, "extra.ts"), "export const e = 1;\nexport const e2 = 2;\n", "utf8");
		expect(probeWorktreeCleanState(wt.path)?.clean).toBe(false);
		expect(computeWorktreeContentFingerprint(wt.path)).not.toBe(fpAuto);
		const snapDirty = JSON.parse(rt.getWfText("boss", { section: "ready", format: "json" })) as GetWfJsonSnapshot;
		expect(snapDirty.workflows?.[0]?.settlement?.diff?.files).toBe(2);
		expect(snapDirty.workflows?.[0]?.settlement?.diff?.added).toBe(3);

		// 3) Commit the new file -> new headSha invalidates clean cache cleanly.
		git(wt.path, ["add", "extra.ts"]);
		git(wt.path, ["commit", "-m", "add extra"]);
		expect(probeWorktreeCleanState(wt.path)?.clean).toBe(true);
		const snapCommitted = JSON.parse(rt.getWfText("boss", { section: "ready", format: "json" })) as GetWfJsonSnapshot;
		expect(snapCommitted.workflows?.[0]?.settlement?.diff?.files).toBe(2);
		expect(snapCommitted.workflows?.[0]?.settlement?.diff?.added).toBe(3);

		// 4) Advance base branch -> new currentBaseSha invalidates clean cache and surfaces drift immediately.
		writeFileSync(join(dir, "base-adv.txt"), "moved\n", "utf8");
		git(dir, ["add", "base-adv.txt"]);
		git(dir, ["commit", "-m", "advance master"]);
		const snapDrift = JSON.parse(rt.getWfText("boss", { section: "ready", format: "json" })) as GetWfJsonSnapshot;
		expect(snapDrift.workflows?.[0]?.settlement?.drift?.aheadCommits).toBe(1);
	});

	it("deduplicates JSON payloads, supports detail=compact/full, wfId/nodeId lookup, and split Text/JSON maxChars budgets with Host/Rack parity", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mei", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "r1", codename: "Rui", role: "reviewer", department: "eng" },
		]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const deptInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
		expect(deptInit.ok).toBe(true);
		const deptWt = deptInit.ok ? deptInit.record! : undefined;

		const wtDone = createWorktree({
			root: dir,
			taskId: "wf-done1",
			owner: "w1",
			department: "eng",
			assigner: "m1",
			baseDir: deptWt!.path,
		});
		writeFileSync(join(wtDone.path, "mod.ts"), "export const x = 1;\n", "utf8");
		git(wtDone.path, ["add", "mod.ts"]);
		git(wtDone.path, ["commit", "-m", "add mod"]);

		const delivWork = memberDeliverableFile(paths, "w1", "t-work-1", 1);
		mkdirSync(dirname(delivWork), { recursive: true });
		writeFileSync(
			delivWork,
			`# Deliverable: t-work-1 (v1)\n\n## Summary\nImplemented mod.ts cleanly.\n\n## Approach\n${"DETAILED_WORK_BODY_".repeat(120)}\n`,
		);
		const delivRev = memberDeliverableFile(paths, "r1", "t-rev-1", 1);
		mkdirSync(dirname(delivRev), { recursive: true });
		writeFileSync(
			delivRev,
			`# Deliverable: t-rev-1 (v1)\n\n## Summary\nReview passed with one minor note.\n\n## Risks\n- Minor edge case on empty input\n`,
		);

		const longBoard = `Shared workflow convention: ${"Keep API backwards-compatible across all callers. ".repeat(10)}`;
		const longNote = `Observation: ${"Remember to recheck timeout handling after retry refactor. ".repeat(8)}`;
		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-done1"] = {
				version: 3,
				id: "wf-done1",
				name: "Feature mod",
				owner: "m1",
				ownerDepartment: "eng",
				round: 1,
				reworkCount: 0,
				worktreeId: "wf-done1",
				contributors: ["w1"],
				entryNodes: ["work"],
				outputNodes: ["review"],
				status: "awaiting_settlement",
				board: longBoard,
				notes: { w1: [longNote] },
				nodes: {
					work: {
						id: "work",
						kind: "agent",
						target: "w1",
						assignedMember: "w1",
						taskId: "t-work-1",
						goal: "Implement mod.ts",
						state: "done",
						pipe: "summary",
						activations: 1,
						outputSummary: "Implemented mod.ts cleanly.",
						outputPath: delivWork,
						deliverableBrief: { summary: "Implemented mod.ts cleanly.", changes: "mod.ts" },
						updatedAt: now - 2_000,
					},
					review: {
						id: "review",
						kind: "agent",
						target: "r1",
						assignedMember: "r1",
						readOnly: true,
						taskId: "t-rev-1",
						goal: "Review mod.ts",
						state: "passed",
						verdict: "pass",
						pipe: "summary",
						activations: 1,
						outputSummary: "Review passed with one minor note.",
						outputPath: delivRev,
						risksCount: 1,
						deliverableBrief: {
							summary: "Review passed with one minor note.",
							verdict: "pass",
							risks: ["Minor edge case on empty input"],
						},
						updatedAt: now - 1_000,
					},
				},
				nodeOrder: ["work", "review"],
				edges: [{ id: "e1", from: "work", to: "review", when: "always", pipe: "summary", back: false }],
				edgeStates: { e1: { token: "fired", runs: 1 } },
				edgeSeq: 1,
				activitySeq: 2,
				createdAt: now - 10_000,
				roundStartedAt: now - 10_000,
				updatedAt: now - 1_000,
			};
			ledger.workflows["wf-blk1"] = {
				version: 3,
				id: "wf-blk1",
				name: "Blocked migration",
				owner: "m1",
				ownerDepartment: "eng",
				round: 2,
				reworkCount: 1,
				contributors: ["w1"],
				entryNodes: ["repair"],
				outputNodes: ["inspect"],
				status: "blocked",
				nodes: {
					repair: {
						id: "repair",
						kind: "agent",
						target: "w1",
						assignedMember: "w1",
						taskId: "t-rep-2",
						goal: "Fix migration",
						state: "done",
						pipe: "summary",
						activations: 2,
						updatedAt: now - 2_000,
					},
					inspect: {
						id: "inspect",
						kind: "agent",
						target: "r1",
						assignedMember: "r1",
						readOnly: true,
						taskId: "t-insp-2",
						goal: "Inspect migration",
						state: "blocked",
						verdict: "fail",
						blockReason: "Loop limit reached (2/2) on inspect -> repair",
						risksCount: 2,
						deliverableBrief: {
							summary: "Two schema mismatches remain.",
							verdict: "fail",
							rootCause: "Missing column default in v2 schema",
							risks: ["Null crash on old rows", "Index not recreated"],
						},
						pipe: "summary",
						activations: 2,
						updatedAt: now - 500,
					},
				},
				nodeOrder: ["repair", "inspect"],
				edges: [{ id: "e1", from: "repair", to: "inspect", when: "always", pipe: "summary", back: false }],
				edgeStates: { e1: { token: "fired", runs: 2 } },
				edgeSeq: 1,
				activitySeq: 4,
				createdAt: now - 12_000,
				roundStartedAt: now - 5_000,
				updatedAt: now - 500,
			};
			markDirty();
		});

		// Record a stale verification entry (mismatched fingerprint) so we can verify stale folding.
		recordTaskVerification(paths, "t-work-1", {
			command: "pnpm unit",
			ok: true,
			exitCode: 0,
			at: now - 4_000,
			durationMs: 1200,
			relCwd: ".",
			fingerprint: "stale-old-fingerprint-0000",
			source: "worker",
		});

		// Archive a workflow to verify single-node lookup on archived workflows as well.
		appendWorkflowHistory(paths, {
			version: 3,
			id: "wf-archnode",
			name: "Archived check",
			owner: "m1",
			ownerDepartment: "eng",
			round: 1,
			reworkCount: 0,
			contributors: ["r1"],
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: now - 20_000,
			finishedAt: now - 15_000,
			nodeSummary: [
				{
					id: "audit",
					kind: "agent",
					state: "done",
					assignedMember: "r1",
					taskId: "t-arch-audit",
					verdict: "pass",
					activations: 1,
					outputSummary: "All checks green.",
					deliverableBrief: { summary: "All checks green.", verdict: "pass" },
				},
			],
			topology: {
				entryNodes: ["audit"],
				outputNodes: ["audit"],
				nodes: { audit: { target: "r1", readOnly: true } },
				edges: [],
			},
		});

		// 1) JSON lossless deduplication + `ready` lean roster omission (`standard` vs `full`)
		const readyStd = JSON.parse(
			rt.getWfText("m1", { section: "ready", format: "json", include: ["deliverables", "integration"] }),
		) as GetWfJsonSnapshot;
		expect(readyStd.members).toBeUndefined();
		expect(readyStd.pools).toBeUndefined();
		expect(readyStd.capacity).toEqual({
			workersBusy: 0,
			workersTotal: 2,
			bgRunning: 0,
			poolQueued: 0,
			ownedWorkflows: 2,
			awaitingDecision: 2,
			reworkingWorkflows: 1,
			ownedWorktrees: 1,
			managersActive: 0,
			managersTotal: 0,
		});
		expect(readyStd.integration?.individual).toBeUndefined();
		const wfDoneStd = readyStd.workflows?.find((w) => w.id === "wf-done1")!;
		expect(wfDoneStd.integration?.status).toBe("clean");
		expect(wfDoneStd.output?.sourceNodeId).toBe("review");
		expect("body" in (wfDoneStd.output ?? {})).toBe(false);
		const reviewNodeStd = wfDoneStd.nodes?.find((n) => n.id === "review")!;
		expect(reviewNodeStd.deliverable).toBeUndefined();
		expect(reviewNodeStd.outputSummary).toBeUndefined();
		expect(reviewNodeStd.deliverableBody).toContain("Review passed with one minor note.");

		const readyFull = JSON.parse(
			rt.getWfText("m1", { section: "ready", format: "json", detail: "full", include: ["deliverables", "integration"] }),
		) as GetWfJsonSnapshot;
		expect(readyFull.members?.length).toBeGreaterThan(0);
		expect(readyFull.integration?.individual?.length).toBe(1);
		const reviewNodeFull = readyFull.workflows?.find((w) => w.id === "wf-done1")?.nodes?.find((n) => n.id === "review")!;
		expect(reviewNodeFull.deliverable?.summary).toBe("Review passed with one minor note.");
		expect(reviewNodeFull.outputSummary).toBe("Review passed with one minor note.");

		// Rack `ready` JSON matches lean dedupe + capacity shape identically
		const rackReadyStd = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready", undefined, undefined, "json", [
				"deliverables",
				"integration",
			]),
		) as GetWfJsonSnapshot;
		expect(rackReadyStd.members).toBeUndefined();
		expect(rackReadyStd.pools).toBeUndefined();
		expect(rackReadyStd.capacity).toEqual(readyStd.capacity);
		expect(rackReadyStd.integration?.individual).toBeUndefined();
		expect(rackReadyStd.workflows?.find((w) => w.id === "wf-done1")?.output?.sourceNodeId).toBe("review");

		// 2) `detail: "compact"` triage view in Text & JSON (Host & Rack)
		const hostCompactText = rt.getWfText("m1", { detail: "compact" });
		const rackCompactText = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			undefined,
			1,
			"all",
			undefined,
			undefined,
			"text",
			undefined,
			undefined,
			undefined,
			undefined,
			"compact",
		);
		expect(hostCompactText).toContain("[ACTIONABLE (2)]");
		expect(hostCompactText).toContain("wf-done1  awaiting_settlement");
		expect(hostCompactText).toContain("wf-blk1  blocked");
		expect(hostCompactText).toContain("[W 0/2 · Q 0 · BG 0]");
		expect(rackCompactText).toBe(hostCompactText);

		const compactJson = JSON.parse(rt.getWfText("m1", { format: "json", detail: "compact" })) as GetWfJsonSnapshot;
		expect(compactJson.members).toBeUndefined();
		expect(compactJson.workflows?.every((w) => w.nodes === undefined)).toBe(true);
		expect(compactJson.workflows?.find((w) => w.id === "wf-blk1")?.blocker).toContain("Loop limit reached");

		// Single-workflow `detail: "compact"` renders concise node table
		const hostSingleCompact = rt.getWfText("m1", { wfId: "wf-blk1", detail: "compact" });
		expect(hostSingleCompact).toContain("[wf-blk1 · Blocked migration] blocked · r2");
		expect(hostSingleCompact).toContain("inspect");
		expect(hostSingleCompact).toContain("Loop limit reached");

		// 3) Single-node lookup `wfId: "wf-xxx/<nodeId>"` and `"wf-xxx#<nodeId>"` (live & archived, Host & Rack, Text & JSON)
		const hostNodeText = rt.getWfText("m1", { wfId: "wf-blk1/inspect" });
		const rackNodeText = readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-blk1#inspect", 1);
		expect(hostNodeText).toContain("[wf-blk1/inspect] blocked");
		expect(hostNodeText).toContain("Blocker: Loop limit reached");
		expect(hostNodeText).toContain("Root cause: Missing column default in v2 schema");
		expect(hostNodeText).toContain("Null crash on old rows");
		expect(rackNodeText).toBe(hostNodeText);

		const hostNodeJson = JSON.parse(rt.getWfText("m1", { wfId: "wf-blk1/inspect", format: "json" })) as GetWfJsonSnapshot;
		const rackNodeJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-blk1/inspect", 1, undefined, undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(hostNodeJson.section).toBe("node");
		expect(hostNodeJson.node?.wfId).toBe("wf-blk1");
		expect(hostNodeJson.node?.id).toBe("inspect");
		expect(hostNodeJson.node?.blockReason).toContain("Loop limit reached");
		expect(rackNodeJson.node).toEqual(hostNodeJson.node);

		const archNodeText = rt.getWfText("m1", { wfId: "wf-archnode/audit" });
		expect(archNodeText).toContain("[wf-archnode/audit] done");
		expect(archNodeText).toContain("(archived)");
		expect(archNodeText).toContain("All checks green.");

		const badNodeText = rt.getWfText("m1", { wfId: "wf-blk1/nonexistent" });
		expect(badNodeText).toContain('node "nonexistent"');
		const badDefNode = rt.getWfText("m1", { wfId: "wf-blk1/inspect", format: "definition" });
		expect(badDefNode).toContain("Refused:");

		// 4) Text `standard` folds long [WORKFLOW BOARD], [WORKFLOW NOTES], and stale [Verification]; `detail: "full"` expands all three
		const stdDetail = rt.getWfText("m1", { wfId: "wf-done1" });
		expect(stdDetail).toContain('[WORKFLOW BOARD] (');
		expect(stdDetail).toContain('pass detail="full" to expand');
		expect(stdDetail).toContain('[WORKFLOW NOTES] (1 target, 1 note; pass detail="full" to expand)');
		expect(stdDetail).toContain("prior stale");
		expect(stdDetail).not.toContain("Keep API backwards-compatible");
		expect(stdDetail).not.toContain("Remember to recheck timeout handling");

		const fullDetail = rt.getWfText("m1", { wfId: "wf-done1", detail: "full" });
		expect(fullDetail).toContain("Keep API backwards-compatible");
		expect(fullDetail).toContain("Remember to recheck timeout handling");
		expect(fullDetail).toContain("pnpm unit");
		expect(fullDetail).not.toContain("prior stale");

		const rackStdDetail = readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-done1", 1);
		expect(rackStdDetail).toContain('pass detail="full" to expand');
		expect(rackStdDetail).toContain("prior stale");
		const rackFullDetail = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			"wf-done1",
			1,
			undefined,
			undefined,
			undefined,
			"text",
			undefined,
			undefined,
			undefined,
			undefined,
			"full",
		);
		expect(rackFullDetail).toContain("Keep API backwards-compatible");
		expect(rackFullDetail).toContain("Remember to recheck timeout handling");

		// 5) Split Text / JSON `maxChars` budget enforcement (Text keeps priority header + hint; JSON always parses cleanly!)
		const longTextBudgeted = rt.getWfText("m1", { wfId: "wf-done1", include: ["deliverables"], maxChars: 500 });
		expect(longTextBudgeted.length).toBeLessThanOrEqual(500);
		expect(longTextBudgeted).toContain("chars omitted by maxChars=500");

		const jsonBudgetedRaw = rt.getWfText("m1", {
			section: "all",
			format: "json",
			include: ["deliverables"],
			maxChars: 900,
		});
		expect(jsonBudgetedRaw.length).toBeLessThanOrEqual(900);
		const jsonBudgeted = JSON.parse(jsonBudgetedRaw) as GetWfJsonSnapshot;
		expect(jsonBudgeted.truncated).toBe(true);
		expect(jsonBudgeted.omitted?.length).toBeGreaterThan(0);

		// 6) `section: "changes"` baseline is immune to `detail: "compact"` and `maxChars` truncation!
		const initChanges = JSON.parse(
			rt.getWfText("boss", { section: "changes", format: "json", detail: "compact", maxChars: 500 }),
		) as { baselineReset?: boolean; truncated?: boolean };
		expect(initChanges.baselineReset).toBe(true);
		const nextChangesNoOp = JSON.parse(
			rt.getWfText("boss", { section: "changes", format: "json" }),
		) as { baselineReset?: boolean; hasChanges?: boolean };
		expect(nextChangesNoOp.baselineReset).toBe(false);
		expect(nextChangesNoOp.hasChanges).toBe(false);
	});

	it("keeps Host and Rack get_wf parity across wfIds+member, format=definition selection, bgRunning capacity, baseSync detail, and corrupt workflows.json", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mina", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
		]);
		saveTeam(paths, team);

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-sync-1"] = {
				version: 3,
				id: "wf-sync-1",
				name: "Synced feature",
				owner: "m1",
				ownerDepartment: "eng",
				round: 1,
				reworkCount: 0,
				worktreeId: "wf-sync-1",
				contributors: ["w1"],
				entryNodes: ["work"],
				outputNodes: ["work"],
				status: "awaiting_settlement",
				baseSync: {
					branch: "dept-eng",
					commit: "abc1234",
					at: now,
					afterRound: 1,
					conflictPending: true,
					conflicting: ["src/a.ts"],
				},
				nodes: {
					work: {
						id: "work",
						kind: "agent",
						target: "w1",
						goal: "Edit src/a.ts",
						state: "done",
						outputSummary: "Edited a.ts",
						pipe: "summary",
						activations: 1,
						updatedAt: now,
					},
				},
				nodeOrder: ["work"],
				edges: [],
				edgeStates: Object.create(null),
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now,
				roundStartedAt: now,
				updatedAt: now,
			};
			markDirty();
		});

		// Seed bg-tasks.json with 2 running tasks for m1 (gen 1) and 1 for boss.
		writeFileSync(
			join(paths.root, "bg-tasks.json"),
			JSON.stringify({
				version: 1,
				nextSeq: 3,
				tasks: [
					{ id: "bg-1", owner: "m1", ownerGeneration: 1, status: "running" },
					{ id: "bg-2", owner: "m1", ownerGeneration: 1, status: "running" },
					{ id: "bg-3", owner: "boss", status: "running" },
				],
			}),
			"utf8",
		);

		const rt = createRuntime(dir);
		const bossTool = createGetWfTool(() => rt);

		// 1) Host `format: "definition"` must enforce validateWfIdSelection when wfId + wfIds are both passed.
		const badDef = await bossTool.execute(
			"gw-def-bad",
			{ wfId: "wf-sync-1", wfIds: ["wf-sync-1"], format: "definition" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(badDef.isError).toBe(true);
		expect((badDef.content[0] as { text: string }).text).toContain("cannot combine wfId and wfIds");

		// 2) Rack `wfIds` + `member` filter must return batch workflow lookup, NOT hijack into profiles.
		const rackBatchWithMember = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			undefined,
			1,
			undefined,
			{ member: "w1" },
			undefined,
			"json",
			undefined,
			["wf-sync-1"],
		);
		const batchParsed = JSON.parse(rackBatchWithMember) as GetWfJsonSnapshot;
		expect(batchParsed.section).toBe("batch");
		expect(batchParsed.workflows?.map((w) => w.id)).toEqual(["wf-sync-1"]);

		// 3) Rack JSON overview reports real `capacity.bgRunning` from bg-tasks.json (2 for m1, not hardcoded 0).
		const rackCompactJson = JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				"m1",
				"manager",
				undefined,
				1,
				"all",
				undefined,
				undefined,
				"json",
				undefined,
				undefined,
				undefined,
				undefined,
				"compact",
			),
		) as GetWfJsonSnapshot;
		expect(rackCompactJson.capacity?.bgRunning).toBe(2);

		// 4) Rack single-workflow text detail surfaces `wf.baseSync` conflict notice matching Host.
		const hostText = rt.getWfText("m1", { wfId: "wf-sync-1" });
		const rackText = readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-sync-1", 1);
		expect(hostText).toContain("Base sync: CONFLICT PENDING from dept-eng@abc1234 (src/a.ts)");
		expect(rackText).toContain("Base sync: CONFLICT PENDING from dept-eng@abc1234 (src/a.ts)");

		// 5) Corrupt workflows.json fails closed in Rack get_wf (both text and definition) and sets isError on the tool.
		writeFileSync(join(paths.root, "workflows.json"), "{corrupt-json", "utf8");
		const memberTool = createMemberGetWfTool((wfId, section, filter, format, include, wfIds, detail, maxChars) =>
			readMemberTasksFromDisk(
				paths.root,
				"m1",
				"manager",
				wfId,
				1,
				section,
				filter,
				undefined,
				format,
				include,
				wfIds,
				undefined,
				undefined,
				detail,
				maxChars,
			),
		);
		const corruptOverview = await memberTool.execute("m-corrupt-1", {}, undefined, undefined, fakeCtx());
		expect(corruptOverview.isError).toBe(true);
		expect((corruptOverview.content[0] as { text: string }).text).toContain(MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX);

		const corruptDef = await memberTool.execute(
			"m-corrupt-2",
			{ wfId: "wf-sync-1", format: "definition" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(corruptDef.isError).toBe(true);
		expect((corruptDef.content[0] as { text: string }).text).toContain(MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX);
	});

	it("keeps pool lifecycle, contextPolicy, acceptingWork, and temporary release blockers symmetrical between Host and Rack get_wf", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Alpha", role: "manager", department: "qa" },
			{ name: "e1", codename: "Bea", role: "explorer", department: "qa" },
			{ name: "te1", codename: "Cal", role: "explorer", department: "qa", temporary: true },
		]);
		team.pools = [
			{ name: "qa-standing", role: "explorer", department: "qa", members: ["e1"], createdAt: new Date().toISOString() },
			{
				name: "qa-temp",
				role: "explorer",
				department: "qa",
				members: ["te1"],
				temporary: true,
				autoReleasePending: true,
				createdAt: new Date().toISOString(),
			},
		];
		saveTeam(paths, team);

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-qa-hold"] = {
				version: 3,
				id: "wf-qa-hold",
				name: "QA Hold",
				owner: "m1",
				ownerDepartment: "qa",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: ["check"],
				outputNodes: ["check"],
				status: "running",
				nodeOrder: ["check"],
				nodes: {
					check: {
						id: "check",
						kind: "agent",
						state: "running",
						target: "qa-temp",
						assignedMember: "te1",
						readOnly: true,
						independent: true,
						pipe: "none",
						goal: "Verify live behavior",
						activations: 1,
						updatedAt: now,
					},
				},
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now - 1_000,
				roundStartedAt: now - 1_000,
				updatedAt: now,
			};
			markDirty();
		});
		writeFileSync(
			join(paths.root, "bg-tasks.json"),
			JSON.stringify({
				version: 1,
				tasks: [{ id: "bg-te1", owner: "te1", status: "running", command: "node -e '1'", startedAt: now }],
			}),
			"utf8",
		);
		mkdirSync(join(paths.root, "worktree-index"), { recursive: true });
		writeFileSync(
			join(paths.root, "worktree-index", "wf-qa-hold.json"),
			JSON.stringify({
				taskId: "wf-qa-hold",
				owner: "te1",
				path: join(paths.root, "worktrees", "wf-qa-hold"),
				branch: "ordon/wf-qa-hold",
				base: "master",
				kind: "task",
			}),
			"utf8",
		);

		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);
		rt.start();

		const hostJson = JSON.parse(rt.getWfText("m1", { format: "json" })) as GetWfJsonSnapshot;
		const rackJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;

		for (const snap of [hostJson, rackJson]) {
			const standing = snap.pools?.find((p) => p.name === "qa-standing");
			expect(standing).toMatchObject({
				name: "qa-standing",
				role: "explorer",
				lifecycle: "standing",
				contextPolicy: "reset_per_task",
				acceptingWork: true,
			});
			expect(standing?.release).toBeUndefined();

			const temp = snap.pools?.find((p) => p.name === "qa-temp");
			expect(temp).toMatchObject({
				name: "qa-temp",
				role: "explorer",
				lifecycle: "temporary",
				contextPolicy: "reset_per_task",
				acceptingWork: true,
				release: {
					scope: "drain",
					armed: true,
					acceptingWork: true,
					liveWorkflowIds: ["wf-qa-hold"],
					blockers: {
						liveWorkflows: 1,
						queuedTasks: 0,
						openTasks: 0,
					},
				},
			});
		}

		// Rack disk reader also captures disk-persisted unmerged worktrees and running bg_tasks for temporary pools.
		const rackTemp = rackJson.pools?.find((p) => p.name === "qa-temp");
		expect(rackTemp?.release?.blockers.unmergedWorktrees).toBe(1);
		expect(rackTemp?.release?.blockers.runningBgTasks).toBe(1);

		// Manager text `[ORG]` views on both Host and Rack surface `standing · reset/task` and temporary release status.
		const hostText = rt.getWfText("m1");
		const rackText = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1);
		for (const text of [hostText, rackText]) {
			expect(text).toContain("pool:qa-standing");
			expect(text).toContain("standing · reset/task");
			expect(text).toContain("pool:qa-temp[temp]");
			expect(text).toContain("temporary · reset/task · accepting · held by 1 live wf");
		}
	});

	it("labels active (queued + running) bg_tasks as active in temporary pool release blockers", () => {
		const held = formatPoolHeldBySummary({
			scope: "drain",
			armed: true,
			acceptingWork: true,
			liveWorkflowIds: [],
			blockers: { queuedTasks: 0, openTasks: 0, liveWorkflows: 0, unmergedWorktrees: 0, runningBgTasks: 1 },
			condition: "wait for active bg_task(s)",
		});
		expect(held).toBe("1 active bg_task");
		expect(held).not.toContain("running bg_task");
	});

	it("allows reviewers and explorers to read archived workflows across their superior subtree, allows independent explorers to read referenced archived wfIds, and resolves closed t-* step tasks", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "rev_root", codename: "Mei", role: "reviewer", department: "" },
			{ name: "exp_root", codename: "Scout", role: "explorer", department: "" },
			{ name: "w_root", codename: "Ada", role: "worker", department: "" },
			{ name: "mgr_eng", codename: "Lead", role: "manager", department: "eng" },
			{ name: "rev_eng", codename: "Kai", role: "reviewer", department: "eng" },
			{ name: "mgr_qa", codename: "QALead", role: "manager", department: "qa" },
		]);
		saveTeam(paths, team);

		const now = Date.now();
		appendWorkflowHistory(paths, {
			version: 3,
			id: "wf-arch-root",
			name: "Root archived fix",
			owner: "boss",
			ownerDepartment: "",
			status: "completed",
			round: 1,
			reworkCount: 0,
			nodeCount: 1,
			edgeCount: 0,
			contributors: ["w_root"],
			createdAt: now - 5_000,
			finishedAt: now - 1_000,
			nodeSummary: [{ id: "work", kind: "agent", state: "done", activations: 1, outputSummary: "Fixed root bug" }],
		});
		appendWorkflowHistory(paths, {
			version: 3,
			id: "wf-arch-eng",
			name: "Eng archived fix",
			owner: "mgr_eng",
			ownerDepartment: "eng",
			status: "completed",
			round: 1,
			reworkCount: 0,
			nodeCount: 1,
			edgeCount: 0,
			contributors: [],
			createdAt: now - 5_000,
			finishedAt: now - 1_000,
			nodeSummary: [{ id: "work", kind: "agent", state: "done", activations: 1, outputSummary: "Fixed eng bug" }],
		});
		appendWorkflowHistory(paths, {
			version: 3,
			id: "wf-arch-qa",
			name: "QA archived fix",
			owner: "mgr_qa",
			ownerDepartment: "qa",
			status: "completed",
			round: 1,
			reworkCount: 0,
			nodeCount: 1,
			edgeCount: 0,
			contributors: [],
			createdAt: now - 5_000,
			finishedAt: now - 1_000,
			nodeSummary: [{ id: "work", kind: "agent", state: "done", activations: 1, outputSummary: "Fixed qa bug" }],
		});
		appendTaskHistory(paths, {
			version: 1,
			taskId: "t-closed-eng-1",
			target: "w_root",
			targetLabel: "Ada",
			department: "eng",
			assigner: "mgr_eng",
			assignerLabel: "Lead",
			assignerDepartment: "eng",
			parentTaskId: "wf-arch-eng",
			title: "Closed eng step",
			text: "Fix eng issue",
			outcome: "done",
			summary: "Merged eng step cleanly",
			createdAt: now - 4_000,
			finishedAt: now - 1_000,
			durationMs: 3_000,
			closedBy: "mgr_eng",
			closedByLabel: "Lead",
		});

		// 1) Boss-direct reviewer & explorer read both Boss root and child-department archived workflows (Boss's subtree).
		expect(readMemberTasksFromDisk(paths.root, "rev_root", "reviewer", "wf-arch-root")).toContain("Root archived fix");
		expect(readMemberTasksFromDisk(paths.root, "rev_root", "reviewer", "wf-arch-eng")).toContain("Eng archived fix");
		expect(readMemberTasksFromDisk(paths.root, "exp_root", "explorer", "wf-arch-root")).toContain("Root archived fix");
		expect(readMemberTasksFromDisk(paths.root, "exp_root", "explorer", "wf-arch-eng")).toContain("Eng archived fix");

		// 2) Eng reviewer reads eng archived wf, but is still blocked from Boss root & sibling qa archived wfs.
		expect(readMemberTasksFromDisk(paths.root, "rev_eng", "reviewer", "wf-arch-eng")).toContain("Eng archived fix");
		expect(readMemberTasksFromDisk(paths.root, "rev_eng", "reviewer", "wf-arch-root")).toContain("outside your visibility scope");
		expect(readMemberTasksFromDisk(paths.root, "rev_eng", "reviewer", "wf-arch-qa")).toContain("outside your visibility scope");

		// 3) Ordinary worker stays blocked from archived workflows it does not own.
		expect(readMemberTasksFromDisk(paths.root, "w_root", "worker", "wf-arch-root")).toContain("outside your visibility scope");

		// 4) Active `independent: true` explorer stays isolated from unmentioned archived workflows,
		//    while archived workflow ids explicitly referenced in its task contract are readable.
		writeTaskLedger(
			paths,
			new Map([
				[
					"t-ind-1",
					{
						taskId: "t-ind-1",
						target: "exp_root",
						assigner: "boss",
						assignerLabel: "boss",
						text: "Clean-room audit of merged changes in worktrees/wf-arch-eng",
						reportPath: "",
						state: "active",
						readOnly: true,
						independent: true,
						createdAt: now,
					},
				],
			]),
		);
		expect(readMemberTasksFromDisk(paths.root, "exp_root", "explorer", "wf-arch-root")).toContain("outside your visibility scope");
		expect(readMemberTasksFromDisk(paths.root, "exp_root", "explorer", "wf-arch-eng")).toContain("Eng archived fix");

		// 5) Closed `t-*` step task lookup returns a clean closed summary instead of "No unclosed tasks you can view".
		const closedForRev = readMemberTasksFromDisk(paths.root, "rev_root", "reviewer", "t-closed-eng-1");
		expect(closedForRev).toContain("[TASK t-closed-eng-1] (closed · done)");
		expect(closedForRev).toContain("Merged eng step cleanly");
		const closedForSelf = readMemberTasksFromDisk(paths.root, "w_root", "worker", "t-closed-eng-1");
		expect(closedForSelf).toContain("[TASK t-closed-eng-1] (closed · done)");

		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
		runtimes.push(rt);
		expect(rt.getWfText("rev_root", { wfId: "wf-arch-root", deliverables: true })).toContain("Root archived fix");
		expect(rt.getWfText("exp_root", { wfId: "wf-arch-eng" })).toContain("Eng archived fix");
		expect(rt.getWfText("exp_root", { wfId: "wf-arch-root" })).toContain("outside your visibility scope");
		expect(rt.getWfText("exp_root", { wfId: "wf-arch-root" })).toContain("outside your visibility scope");
	});
});
