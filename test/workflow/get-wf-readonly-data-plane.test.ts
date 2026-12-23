import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { memberDeliverableFile, stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createGetWfTool } from "../../src/tools/boss/get-wf.js";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.js";
import { createWorktree } from "../../src/workflow/worktree.js";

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
	const dir = mkdtempSync(join(tmpdir(), "steward-getwf-dataplane-"));
	tempDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "shared.txt"), ["line-1", "line-2", "line-3", ""].join("\n"));
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

function createRuntime(dir: string): StewardRuntime {
	const rt = new StewardRuntime({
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
		const paths = stewardPaths(dir);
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
		expect(wfA.output?.body).toContain("# Deliverable A");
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

		// 3) Reject combining wfId and wfIds, and fail closed on unknown id in wfIds
		const badCombine = await getWfTool.execute(
			"gw-bad",
			{ wfId: "wf-a", wfIds: ["wf-b"], format: "json" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(badCombine.isError).toBe(true);

		const badMissing = await getWfTool.execute(
			"gw-miss",
			{ wfIds: ["wf-a", "wf-does-not-exist"], format: "json" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(badMissing.isError).toBe(true);
	});

	it("supports diff on running workflows and manager disk-side Rack batch lookup with integration preview against department branch", () => {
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

		// Manager cannot inspect Boss's out-of-scope workflow via wfIds
		const denied = readMemberTasksFromDisk(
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
			["wf-boss-only"],
		);
		expect(denied).toContain("Workflow not found:");
	});
});
