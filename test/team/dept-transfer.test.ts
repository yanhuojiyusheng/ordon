import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { patchConfigFile } from "../../src/project/config.js";
import { ordonPaths } from "../../src/project/paths.js";
import { loadTeam } from "../../src/team/team.js";
import { createDeptTool } from "../../src/tools/boss/dept.js";
import { mutateWorkflowLedger, readWorkflowLedgerStrict } from "../../src/workflow/graph-store.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { inspectRuntimeStateForHost, reconcileRuntimeStateForHost } from "../../src/workflow/state-reconcile.js";
import { readPendingWorktreeMergeMarker, writePendingWorktreeMergeMarker } from "../../src/workflow/task-history.js";
import { freshTemplateRepo } from "../helpers/fixture.js";

const tmpDirs: string[] = [];
const runtimes: OrdonRuntime[] = [];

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

function makeDummyCtx(dir: string) {
	return {
		cwd: dir,
		hasUI: false,
		ui: { notify: () => {}, select: async () => undefined },
		sessionManager: { getBranch: () => [] },
	} as unknown as Parameters<ReturnType<typeof createDeptTool>["execute"]>[4];
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
	return res.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

it("dept transfer previews cleanly and transfers members, running/awaiting workflows, and worktrees to a department manager with intact two-layer merge", async () => {
	const dir = freshTemplateRepo("dept-transfer-e2e");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";

	let releaseBo: (() => void) | undefined;
	const boGate = new Promise<void>((resolve) => {
		releaseBo = resolve;
	});
	rt.pool.runTask = async (member) => {
		if (member === "an") {
			const active = rt.assignedTasksOf("an").find((t) => t.state === "active");
			if (active) {
				const wt = rt.worktreeOf(active.workflowId!);
				if (wt) writeFileSync(join(wt.path, "a.ts"), "export const a = 'from-an';\n", "utf8");
				await rt.handleMemberRpc("an", {
					kind: "deliver",
					requestId: `del-${active.taskId}`,
					generation: 1,
					taskId: active.taskId,
					fields: { summary: "Implemented a.ts" },
					body: "Done a.ts",
				});
			}
			return { status: "done", text: "done" };
		}
		if (member === "bo") {
			await boGate;
			const active = rt.assignedTasksOf("bo").find((t) => t.state === "active");
			if (active) {
				const wt = rt.worktreeOf(active.workflowId!);
				if (wt) writeFileSync(join(wt.path, "b.ts"), "export const b = 'from-bo';\n", "utf8");
				await rt.handleMemberRpc("bo", {
					kind: "deliver",
					requestId: `del-${active.taskId}`,
					generation: 1,
					taskId: active.taskId,
					fields: { summary: "Implemented b.ts" },
					body: "Done b.ts",
				});
			}
			return { status: "done", text: "done" };
		}
		return { status: "done", text: "done" };
	};

	const hired = await rt.hire([
		{ name: "an", codename: "An", role: "worker", department: "" },
		{ name: "bo", codename: "Bo", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const wfA = await rt.createWf("boss", { target: "an", goal: "Build a.ts", writeScope: ["a.ts"] });
	expect(wfA.ok && wfA.wfId, wfA.message).toBeTruthy();
	const wfB = await rt.createWf("boss", { target: "bo", goal: "Build b.ts", writeScope: ["b.ts"] });
	expect(wfB.ok && wfB.wfId, wfB.message).toBeTruthy();

	await waitUntil(
		() => readWorkflowLedgerStrict(paths).workflows[wfA.wfId!]?.status === "awaiting_settlement",
		5_000,
		"wfA awaiting_settlement",
	);
	await waitUntil(
		() => rt.assignedTasksOf("bo").some((t) => t.state === "active" && t.workflowId === wfB.wfId),
		5_000,
		"bo active on wfB",
	);

	const origBaseCommitA = rt.worktreeOf(wfA.wfId!)!.baseCommit;
	const origBaseCommitB = rt.worktreeOf(wfB.wfId!)!.baseCommit;
	const deptTool = createDeptTool(() => rt);
	const ctx = makeDummyCtx(dir);

	// 1) Preview dry-run: accurate counts & zero mutations.
	const prev = await deptTool.execute(
		"tr-prev",
		{
			action: "transfer",
			department: "runtime",
			members: ["an", "bo"],
			workflows: [wfA.wfId!, wfB.wfId!],
			preview: true,
		},
		undefined,
		undefined,
		ctx,
	);
	expect(prev.isError, textOf(prev)).toBeFalsy();
	const prevText = textOf(prev);
	expect(prevText).toContain("Management transfer (preview");
	expect(prevText).toContain("Members");
	expect(prevText).toContain("Running workflows");
	expect(prevText).toContain("Awaiting settlement");
	expect(prevText).toContain("Attached worktrees");
	expect(prevText).toContain("boss -> runtime manager (Mia/m1)");
	expect(prevText).toContain("Unchanged");
	expect(prevText).toContain("Conflicts\n  None");
	expect(prevText).not.toContain("[Capacity]");
	// Still untouched on disk:
	expect(loadTeam(paths).members.an?.department).toBe("");
	expect(readWorkflowLedgerStrict(paths).workflows[wfA.wfId!]?.owner).toBe("boss");
	expect(rt.departmentWorktreeOf("runtime")).toBeUndefined();

	// 2) Execute transfer: moves members, retargets worktrees to dept-runtime, transfers workflows & open step tasks.
	const committed = await deptTool.execute(
		"tr-exec",
		{
			action: "transfer",
			department: "runtime",
			members: ["an", "bo"],
			workflows: [wfA.wfId!, wfB.wfId!],
		},
		undefined,
		undefined,
		ctx,
	);
	expect(committed.isError, textOf(committed)).toBeFalsy();
	expect(textOf(committed)).toContain("Management transfer completed");
	expect(textOf(committed)).toContain("[Capacity]");

	const teamAfter = loadTeam(paths);
	expect(teamAfter.members.an?.department).toBe("runtime");
	expect(teamAfter.members.bo?.department).toBe("runtime");

	const ledgerAfter = readWorkflowLedgerStrict(paths);
	expect(ledgerAfter.workflows[wfA.wfId!]?.owner).toBe("m1");
	expect(ledgerAfter.workflows[wfA.wfId!]?.ownerDepartment).toBe("runtime");
	expect(ledgerAfter.workflows[wfB.wfId!]?.owner).toBe("m1");
	expect(ledgerAfter.workflows[wfB.wfId!]?.ownerDepartment).toBe("runtime");

	const deptWt = rt.departmentWorktreeOf("runtime");
	expect(deptWt, "transfer lazily initializes dept-runtime worktree").toBeDefined();
	const wtA = rt.worktreeOf(wfA.wfId!)!;
	const wtB = rt.worktreeOf(wfB.wfId!)!;
	expect(wtA.department).toBe("runtime");
	expect(wtA.assigner).toBe("m1");
	expect(wtA.parentTaskId).toBe(deptWt!.taskId);
	expect(wtA.base).toBe(deptWt!.branch);
	expect(wtA.baseCommit).toBe(origBaseCommitA);
	expect(wtB.department).toBe("runtime");
	expect(wtB.parentTaskId).toBe(deptWt!.taskId);
	expect(wtB.baseCommit).toBe(origBaseCommitB);

	const boStep = rt.assignedTasksOf("bo").find((t) => t.workflowId === wfB.wfId)!;
	expect(boStep.assigner).toBe("m1");
	expect(boStep.assignerDepartment).toBe("runtime");

	// 3) Manager m1 can now settle & merge wfA directly into dept-runtime (two-layer boundary: root master stays clean!).
	const mgrMergeA = await rt.handleMemberRpc("m1", {
		kind: "finish_wf",
		requestId: "fin-a",
		generation: 1,
		wfId: wfA.wfId!,
		merge: true,
	});
	expect(mgrMergeA.ok, mgrMergeA.text).toBe(true);
	expect(readFileSync(join(deptWt!.path, "a.ts"), "utf8")).toContain("from-an");
	expect(() => readFileSync(join(dir, "a.ts"), "utf8")).toThrow();

	// 4) Running worker bo finishes wfB without interruption -> m1 merges wfB into dept-runtime -> Boss merges dept-runtime into root.
	releaseBo?.();
	await waitUntil(
		() => readWorkflowLedgerStrict(paths).workflows[wfB.wfId!]?.status === "awaiting_settlement",
		5_000,
		"wfB awaiting_settlement",
	);
	const mgrMergeB = await rt.handleMemberRpc("m1", {
		kind: "finish_wf",
		requestId: "fin-b",
		generation: 1,
		wfId: wfB.wfId!,
		merge: true,
	});
	expect(mgrMergeB.ok, mgrMergeB.text).toBe(true);
	expect(readFileSync(join(deptWt!.path, "b.ts"), "utf8")).toContain("from-bo");

	const bossMergeDept = await rt.settleWorktree(deptWt!.taskId, "merge");
	expect(bossMergeDept.ok, bossMergeDept.message).toBe(true);
	expect(readFileSync(join(dir, "a.ts"), "utf8")).toContain("from-an");
	expect(readFileSync(join(dir, "b.ts"), "utf8")).toContain("from-bo");
});

it("dept transfer fails closed on out-of-scope participants, diverged department baseline, and flags unselected member workflows", async () => {
	const dir = freshTemplateRepo("dept-transfer-conflicts");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const hired = await rt.hire([
		{ name: "an", codename: "An", role: "worker", department: "" },
		{ name: "bo", codename: "Bo", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	// Create dept-runtime at initial commit C0 BEFORE advancing master to C1.
	const initDept = rt.ensureDepartmentWorktree("runtime", { owner: "m1", assigner: "boss" });
	expect(initDept.ok, initDept.message).toBe(true);
	if (!initDept.ok) throw new Error(initDept.message);

	// Advance master to C1 so dept-runtime lags behind C1.
	writeFileSync(join(dir, "root-new.txt"), "root advance\n", "utf8");
	gitIn(dir, "add", "root-new.txt");
	gitIn(dir, "commit", "-m", "advance root");

	const wf1 = await rt.createWf("boss", { target: "an", goal: "Work on C1", writeScope: ["x.ts"] });
	expect(wf1.ok && wf1.wfId, wf1.message).toBeTruthy();
	const wf2 = await rt.createWf("boss", { target: "an", goal: "Other boss workflow", writeScope: ["y.ts"] });
	expect(wf2.ok && wf2.wfId, wf2.message).toBeTruthy();
	await waitUntil(() => Boolean(rt.worktreeOf(wf1.wfId!)), 5_000, "wf1 worktree created");

	// 1) Missing participant `an` (not moved) + diverged dept-runtime baseline -> both conflicts reported!
	const conflictRes = await rt.transferToDepartment({
		department: "runtime",
		workflows: [wf1.wfId!],
		preview: true,
	});
	expect(conflictRes.ok).toBe(false);
	expect(conflictRes.conflicts?.some((c) => c.includes('participant "an"'))).toBe(true);
	expect(conflictRes.conflicts?.some((c) => c.includes("does not contain") && c.includes("worktree({ action: \"sync\""))).toBe(true);

	// Commit with conflicts must be refused with zero mutations.
	const refused = await rt.transferToDepartment({
		department: "runtime",
		members: ["an"],
		workflows: [wf1.wfId!],
	});
	expect(refused.ok).toBe(false);
	expect(refused.message).toContain("Transfer refused");
	expect(loadTeam(paths).members.an?.department).toBe("");
	expect(readWorkflowLedgerStrict(paths).workflows[wf1.wfId!]?.owner).toBe("boss");

	// 2) Sync dept-runtime up to master -> baseline conflict clears, and preview notes unselected wf2 staying with boss!
	const synced = rt.syncWorktree(initDept.record.taskId);
	expect(synced.ok, synced.message).toBe(true);

	const cleanPreview = await rt.transferToDepartment({
		department: "runtime",
		members: ["an"],
		workflows: [wf1.wfId!],
		preview: true,
	});
	expect(cleanPreview.ok, cleanPreview.message).toBe(true);
	expect(cleanPreview.message).toContain("Conflicts\n  None");
	expect(cleanPreview.message).toContain(`Unselected workflows staying with boss`);
	expect(cleanPreview.message).toContain(wf2.wfId!);

	const okTransfer = await rt.transferToDepartment({
		department: "runtime",
		members: ["an"],
		workflows: [wf1.wfId!],
	});
	expect(okTransfer.ok, okTransfer.message).toBe(true);
	expect(readWorkflowLedgerStrict(paths).workflows[wf1.wfId!]?.owner).toBe("m1");
	expect(readWorkflowLedgerStrict(paths).workflows[wf2.wfId!]?.owner).toBe("boss");
});

it("parent manager can transfer live workflows down to a direct child sub-department manager via member_rpc", async () => {
	const dir = freshTemplateRepo("dept-transfer-nested");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	patchConfigFile(paths.projectConfig, { maxDepartmentDepth: 2 });
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const hired = await rt.hire([
		{ name: "m_eng", codename: "EngLead", role: "manager", department: "eng" },
		{ name: "w_eng", codename: "Ada", role: "worker", department: "eng" },
		{ name: "m_sub", codename: "SubLead", role: "manager", department: "sub", parentDepartment: "eng" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const subWf = await rt.createWf("m_eng", { target: "w_eng", goal: "Implement sub module", writeScope: ["sub.ts"] });
	expect(subWf.ok && subWf.wfId, subWf.message).toBeTruthy();
	await waitUntil(() => Boolean(rt.worktreeOf(subWf.wfId!)), 5_000, "subWf worktree created");

	// Self-transfer must be refused.
	const selfRefused = await rt.handleMemberRpc("m_eng", {
		kind: "dept",
		requestId: "tr-self",
		generation: 1,
		action: "transfer",
		department: "eng",
		workflows: [subWf.wfId!],
	});
	expect(selfRefused.ok).toBe(false);
	expect(selfRefused.text).toContain("Cannot transfer from \"eng\" to itself");

	// Valid downward transfer to direct child sub-department `sub`.
	const nestedRes = await rt.handleMemberRpc("m_eng", {
		kind: "dept",
		requestId: "tr-sub",
		generation: 1,
		action: "transfer",
		department: "sub",
		members: ["w_eng"],
		workflows: [subWf.wfId!],
	});
	expect(nestedRes.ok, nestedRes.text).toBe(true);
	expect(loadTeam(paths).members.w_eng?.department).toBe("sub");
	const wfAfter = readWorkflowLedgerStrict(paths).workflows[subWf.wfId!]!;
	expect(wfAfter.owner).toBe("m_sub");
	expect(wfAfter.ownerDepartment).toBe("sub");
	const subDeptWt = rt.departmentWorktreeOf("sub");
	expect(subDeptWt).toBeDefined();
	expect(rt.worktreeOf(subWf.wfId!)?.parentTaskId).toBe(subDeptWt!.taskId);
});

it("doctor reconcile detects and idempotently repairs WORKFLOW_OWNERSHIP_DRIFT left by an interrupted transfer", async () => {
	const dir = freshTemplateRepo("dept-transfer-reconcile");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const hired = await rt.hire([
		{ name: "an", codename: "An", role: "worker", department: "runtime" },
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
	]);
	expect(hired.ok, hired.message).toBe(true);
	const initDept = rt.ensureDepartmentWorktree("runtime", { owner: "m1", assigner: "boss" });
	expect(initDept.ok, initDept.message).toBe(true);
	if (!initDept.ok) throw new Error(initDept.message);

	// Launch a Boss workflow with overrideManager so wt/<wfId> points to root and step task has assigner="boss".
	const wf = await rt.createWf("boss", {
		target: "an",
		goal: "Patch x.ts",
		writeScope: ["x.ts"],
		overrideManager: true,
	});
	expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
	await waitUntil(
		() => Boolean(rt.worktreeOf(wf.wfId!)) && rt.assignedTasksOf("an").some((t) => t.workflowId === wf.wfId),
		5_000,
		"wf worktree and step task ready",
	);

	// Simulate crash mid-transfer: workflows.json already updated to m1/runtime while worktree-index & tasks.json still point to boss/root!
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const live = ledger.workflows[wf.wfId!]!;
		live.owner = "m1";
		live.ownerDepartment = "runtime";
		markDirty();
	});

	const host = (rt as unknown as { host: Parameters<typeof inspectRuntimeStateForHost>[0] }).host;
	const before = inspectRuntimeStateForHost(host);
	const driftFindings = before.findings.filter((f) => f.code === "WORKFLOW_OWNERSHIP_DRIFT");
	expect(driftFindings.length).toBeGreaterThanOrEqual(2);
	expect(driftFindings.every((f) => f.autoFixable)).toBe(true);

	const fixed = await reconcileRuntimeStateForHost(
		host,
		(rt as unknown as { workflowEngineHooks(): Parameters<typeof reconcileRuntimeStateForHost>[1] }).workflowEngineHooks(),
		{ apply: true },
	);
	expect(fixed.applied).toBe(true);
	expect(fixed.after.findings.filter((f) => f.code === "WORKFLOW_OWNERSHIP_DRIFT")).toHaveLength(0);

	const repairedWt = rt.worktreeOf(wf.wfId!)!;
	expect(repairedWt.department).toBe("runtime");
	expect(repairedWt.assigner).toBe("m1");
	expect(repairedWt.parentTaskId).toBe(initDept.record.taskId);
	expect(repairedWt.base).toBe(initDept.record.branch);

	const repairedTask = rt.assignedTasksOf("an").find((t) => t.workflowId === wf.wfId)!;
	expect(repairedTask.assigner).toBe("m1");
	expect(repairedTask.assignerDepartment).toBe("runtime");
});

it("doctor does not revert subordinate tasks to former manager after normal manager replacement (m1 -> m2)", async () => {
	const dir = freshTemplateRepo("dept-transfer-mgr-replace-doctor");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const hired = await rt.hire([
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
		{ name: "m2", codename: "Noah", role: "worker", department: "runtime" },
		{ name: "an", codename: "An", role: "worker", department: "runtime" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const wf = await rt.createWf("m1", { target: "an", goal: "Build runtime fix", writeScope: ["r.ts"] });
	expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
	await waitUntil(
		() => rt.assignedTasksOf("an").some((t) => t.workflowId === wf.wfId && t.assigner === "m1"),
		5_000,
		"an task dispatched by m1",
	);

	// Appoint m2 as the new sitting manager of runtime; an's live task transfers to m2 while wf.owner stays historical m1.
	const deptTool = createDeptTool(() => rt);
	const appoint = await deptTool.execute(
		"appoint-m2",
		{ action: "lead", department: "runtime", manager: "m2" },
		undefined,
		undefined,
		{} as never,
	);
	expect(appoint.isError).toBeFalsy();
	expect(loadTeam(paths).departments.find((d) => d.name === "runtime")?.manager).toBe("m2");
	expect(readWorkflowLedgerStrict(paths).workflows[wf.wfId!]?.owner).toBe("m1");
	expect(rt.assignedTasksOf("an").find((t) => t.workflowId === wf.wfId)?.assigner).toBe("m2");

	const host = (rt as unknown as { host: Parameters<typeof inspectRuntimeStateForHost>[0] }).host;
	const inspectBefore = inspectRuntimeStateForHost(host);
	expect(inspectBefore.findings.filter((f) => f.code === "WORKFLOW_OWNERSHIP_DRIFT")).toHaveLength(0);

	// Running doctor --fix must preserve m2 as assigner and never revert back to former manager m1!
	const fixed = await reconcileRuntimeStateForHost(
		host,
		(rt as unknown as { workflowEngineHooks(): Parameters<typeof reconcileRuntimeStateForHost>[1] }).workflowEngineHooks(),
		{ apply: true },
	);
	expect(fixed.after.findings.filter((f) => f.code === "WORKFLOW_OWNERSHIP_DRIFT")).toHaveLength(0);
	const taskAfter = rt.assignedTasksOf("an").find((t) => t.workflowId === wf.wfId)!;
	expect(taskAfter.assigner).toBe("m2");
	expect(taskAfter.assignerDepartment).toBe("runtime");
});

it("rolls back earlier retargeted worktrees completely when a subsequent worktree fails mid-batch", async () => {
	const dir = freshTemplateRepo("dept-transfer-partial-wt-rollback");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const hired = await rt.hire([
		{ name: "an", codename: "An", role: "worker", department: "" },
		{ name: "bo", codename: "Bo", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const wfA = await rt.createWf("boss", { target: "an", goal: "Task A", writeScope: ["a.ts"] });
	const wfB = await rt.createWf("boss", { target: "bo", goal: "Task B", writeScope: ["b.ts"] });
	expect(wfA.ok && wfA.wfId, wfA.message).toBeTruthy();
	expect(wfB.ok && wfB.wfId, wfB.message).toBeTruthy();
	await waitUntil(
		() => Boolean(rt.worktreeOf(wfA.wfId!)) && Boolean(rt.worktreeOf(wfB.wfId!)),
		5_000,
		"both pipeline worktrees ready",
	);
	const wtABefore = rt.worktreeOf(wfA.wfId!)!;
	const wtBBefore = rt.worktreeOf(wfB.wfId!)!;
	const origBase = wtABefore.base;
	expect(origBase).toBe("main");
	expect(wtABefore.parentTaskId).toBeUndefined();
	expect(wtBBefore.base).toBe(origBase);

	// Trigger a deterministic mid-batch failure on Worktree B inside the commit lock after Worktree A has already been retargeted.
	const origWorktreeOf = rt.worktreeOf.bind(rt);
	let wfBLookups = 0;
	rt.worktreeOf = ((id: string) => {
		const rec = origWorktreeOf(id);
		if (id === wfB.wfId && rec) {
			wfBLookups += 1;
			// Preview calls worktreeOf(wfB) first; inside the commit lock return a record whose index file does not exist so retargetWorktreeRecord fails on B after A succeeds.
			if (wfBLookups >= 2) {
				return { ...rec, taskId: "wf-missing-index-sim" };
			}
		}
		return rec;
	}) as typeof rt.worktreeOf;

	const failed = await rt.transferToDepartment({
		department: "runtime",
		members: ["an", "bo"],
		workflows: [wfA.wfId!, wfB.wfId!],
	});
	rt.worktreeOf = origWorktreeOf;

	expect(failed.ok).toBe(false);
	expect(failed.message).toContain("Transfer rolled back due to persistence error");

	// Both workflows AND Worktree A (which had already succeeded before Worktree B failed!) must be completely rolled back!
	expect(readWorkflowLedgerStrict(paths).workflows[wfA.wfId!]?.owner).toBe("boss");
	expect(readWorkflowLedgerStrict(paths).workflows[wfB.wfId!]?.owner).toBe("boss");
	expect(loadTeam(paths).members.an?.department).toBe("");
	expect(loadTeam(paths).members.bo?.department).toBe("");
	const wtAAfter = rt.worktreeOf(wfA.wfId!)!;
	expect(wtAAfter.base).toBe(origBase);
	expect(wtAAfter.parentTaskId).toBeUndefined();
	expect(wtAAfter.department).toBe("");
	const wtBAfter = rt.worktreeOf(wfB.wfId!)!;
	expect(wtBAfter.base).toBe(origBase);
	expect(wtBAfter.parentTaskId).toBeUndefined();
});

it("transfer preview explicitly surfaces manager-to-worker demotion and vacated source departments", async () => {
	const dir = freshTemplateRepo("dept-transfer-mgr-demotion-preview");
	tmpDirs.push(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";

	const hired = await rt.hire([
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
		{ name: "m2", codename: "Gabe", role: "manager", department: "graph" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const preview = await rt.transferToDepartment({
		department: "runtime",
		members: ["m2"],
		preview: true,
	});
	expect(preview.ok, preview.message).toBe(true);
	expect(preview.preview).toBe(true);
	expect(preview.message).toContain("Role changes");
	expect(preview.message).toContain("m2 (Gabe): manager -> worker");
	expect(preview.message).toContain("Vacated departments");
	expect(preview.message).toContain("graph: m2 (Gabe) -> vacant");
});

it("transfer preview rework rebind hints match live create_wf rework dispatchability (peer OK, self-target & cross-branch warned)", async () => {
	const dir = freshTemplateRepo("dept-transfer-rework-rebind-hint");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const hired = await rt.hire([
		{ name: "an", codename: "An", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
		{ name: "m2", codename: "OpsLead", role: "manager", department: "ops" },
		{ name: "w_ops", codename: "OpsW", role: "worker", department: "ops" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	// 1) Boss-direct worker `an` is a fractal peer of 1st-level manager `m1`: preview must NOT falsely warn,
	//    and live round #2 rework by `m1` succeeds verbatim without rebinding!
	const wfPeer = await rt.createWf("boss", { target: "an", goal: "Peer fix", writeScope: ["p.ts"] });
	expect(wfPeer.ok && wfPeer.wfId, wfPeer.message).toBeTruthy();
	await waitUntil(() => Boolean(rt.worktreeOf(wfPeer.wfId!)), 5_000, "wfPeer worktree ready");
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const live = ledger.workflows[wfPeer.wfId!]!;
		live.status = "awaiting_settlement";
		live.nodes.step!.state = "done";
		markDirty();
	});

	const peerPreview = await rt.transferToDepartment({
		department: "runtime",
		workflows: [wfPeer.wfId!],
		preview: true,
	});
	expect(peerPreview.ok, peerPreview.message).toBe(true);
	expect(peerPreview.message).not.toContain("Rework targets requiring rebind");
	const peerTransfer = await rt.transferToDepartment({
		department: "runtime",
		workflows: [wfPeer.wfId!],
	});
	expect(peerTransfer.ok, peerTransfer.message).toBe(true);
	const peerRework = await rt.createWf("m1", { wfId: wfPeer.wfId!, context: "Round 2 tweak" });
	expect(peerRework.ok, peerRework.message).toBe(true);

	// 2) Workflow whose executor IS the receiving manager `m1`: preview MUST warn (cannot self-dispatch),
	//    matching live round #2 rework refusal!
	const wfSelf = await rt.createWf("boss", { target: "m1", goal: "Manager deliverable" });
	expect(wfSelf.ok && wfSelf.wfId, wfSelf.message).toBeTruthy();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const live = ledger.workflows[wfSelf.wfId!]!;
		live.status = "awaiting_settlement";
		live.nodes.step!.state = "done";
		markDirty();
	});
	const selfPreview = await rt.transferToDepartment({
		department: "runtime",
		workflows: [wfSelf.wfId!],
		preview: true,
	});
	expect(selfPreview.ok, selfPreview.message).toBe(true);
	expect(selfPreview.message).toContain("Conflicts\n  None");
	expect(selfPreview.message).toContain("Rework targets requiring rebind");
	expect(selfPreview.message).toContain(`${wfSelf.wfId!}/step -> m1`);
	expect(selfPreview.message).toContain("cannot dispatch a workflow to itself");
	const selfTransfer = await rt.transferToDepartment({
		department: "runtime",
		workflows: [wfSelf.wfId!],
	});
	expect(selfTransfer.ok, selfTransfer.message).toBe(true);
	const selfRework = await rt.createWf("m1", { wfId: wfSelf.wfId!, context: "Round 2 self" });
	expect(selfRework.ok).toBe(false);
	expect(selfRework.message).toContain("cannot create_wf for yourself");

	// 3) Cross-department worker `w_ops` (in staffed `ops`) stays out of scope for `m1`: preview warns,
	//    and live round #2 rework is refused; moving `w_ops` into `runtime` clears the warning!
	const wfCross = await rt.createWf("boss", {
		target: "w_ops",
		goal: "Cross-branch work",
		writeScope: ["o.ts"],
		overrideManager: true,
	});
	expect(wfCross.ok && wfCross.wfId, wfCross.message).toBeTruthy();
	await waitUntil(() => Boolean(rt.worktreeOf(wfCross.wfId!)), 5_000, "wfCross worktree ready");
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const live = ledger.workflows[wfCross.wfId!]!;
		live.status = "awaiting_settlement";
		live.nodes.step!.state = "done";
		markDirty();
	});
	const crossWithoutMove = await rt.transferToDepartment({
		department: "runtime",
		workflows: [wfCross.wfId!],
		preview: true,
	});
	expect(crossWithoutMove.ok, crossWithoutMove.message).toBe(true);
	expect(crossWithoutMove.message).toContain("Rework targets requiring rebind");
	expect(crossWithoutMove.message).toContain(`${wfCross.wfId!}/step -> w_ops`);

	const crossWithMove = await rt.transferToDepartment({
		department: "runtime",
		members: ["w_ops"],
		workflows: [wfCross.wfId!],
		preview: true,
	});
	expect(crossWithMove.ok, crossWithMove.message).toBe(true);
	expect(crossWithMove.message).not.toContain("Rework targets requiring rebind");

	// 4) Passing target manager `m1` itself in `members` (already in `runtime`) must NOT demote `m1` in `projectedTeam`
	//    or falsely flag `an` as needing rebind!
	const wfAlreadyIn = await rt.createWf("boss", { target: "an", goal: "Peer check 2", writeScope: ["p2.ts"] });
	expect(wfAlreadyIn.ok && wfAlreadyIn.wfId, wfAlreadyIn.message).toBeTruthy();
	await waitUntil(() => Boolean(rt.worktreeOf(wfAlreadyIn.wfId!)), 5_000, "wfAlreadyIn worktree ready");
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const live = ledger.workflows[wfAlreadyIn.wfId!]!;
		live.status = "awaiting_settlement";
		live.nodes.step!.state = "done";
		markDirty();
	});
	const redundantMgrPreview = await rt.transferToDepartment({
		department: "runtime",
		members: ["m1"],
		workflows: [wfAlreadyIn.wfId!],
		preview: true,
	});
	expect(redundantMgrPreview.ok, redundantMgrPreview.message).toBe(true);
	expect(redundantMgrPreview.message).not.toContain("Rework targets requiring rebind");
	expect(redundantMgrPreview.message).not.toContain("Role changes");

	// 5) `blocked` workflow whose executor is the receiving manager `m1` must also surface rework rebind warning!
	const wfBlockedSelf = await rt.createWf("boss", { target: "m1", goal: "Blocked manager step" });
	expect(wfBlockedSelf.ok && wfBlockedSelf.wfId, wfBlockedSelf.message).toBeTruthy();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const live = ledger.workflows[wfBlockedSelf.wfId!]!;
		live.status = "blocked";
		live.nodes.step!.state = "blocked";
		live.nodes.step!.blockReason = "simulated failure";
		markDirty();
	});
	const blockedSelfPreview = await rt.transferToDepartment({
		department: "runtime",
		workflows: [wfBlockedSelf.wfId!],
		preview: true,
	});
	expect(blockedSelfPreview.ok, blockedSelfPreview.message).toBe(true);
	expect(blockedSelfPreview.message).toContain("Conflicts\n  None");
	expect(blockedSelfPreview.message).toContain("Rework targets requiring rebind");
	expect(blockedSelfPreview.message).toContain(`${wfBlockedSelf.wfId!}/step -> m1`);
});

it("regression (1228 wf-7e937c97): multi-node workflow created under Boss root advances to downstream review after dept transfer without parentWfId ownership failure, and dept-* merge leaks no pending-worktree-merges marker", async () => {
	const dir = freshTemplateRepo("dept-transfer-boss-root-downstream");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";

	let releaseStep: (() => void) | undefined;
	const stepGate = new Promise<void>((resolve) => {
		releaseStep = resolve;
	});

	rt.pool.runTask = async (member) => {
		if (member === "kai") {
			await stepGate;
			const active = rt.assignedTasksOf("kai").find((t) => t.state === "active");
			if (active) {
				const wt = rt.worktreeOf(active.workflowId!);
				if (wt) writeFileSync(join(wt.path, "trash.ts"), "export const cleaned = true;\n", "utf8");
				await rt.handleMemberRpc("kai", {
					kind: "deliver",
					requestId: `del-${active.taskId}`,
					generation: 1,
					taskId: active.taskId,
					fields: { summary: "Fixed missing source trash row" },
					body: "Done trash.ts",
				});
			}
			return { status: "done", text: "done" };
		}
		if (member === "lan") {
			const active = rt.assignedTasksOf("lan").find((t) => t.state === "active");
			if (active) {
				await rt.handleMemberRpc("lan", {
					kind: "deliver",
					requestId: `del-${active.taskId}`,
					generation: 1,
					taskId: active.taskId,
					fields: { summary: "LGTM", verdict: "pass" },
					body: "Verified trash.ts",
				});
			}
			return { status: "done", text: "done" };
		}
		return { status: "done", text: "done" };
	};

	const rootWf = await rt.createWf("boss", { target: "boss", goal: "Full sprint root goal" });
	expect(rootWf.ok && rootWf.wfId, rootWf.message).toBeTruthy();

	const hired = await rt.hire([
		{ name: "kai", codename: "Kai", role: "worker", department: "" },
		{ name: "lan", codename: "Lan", role: "reviewer", department: "" },
		{ name: "yuan", codename: "Yuan", role: "manager", department: "history" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const multi = await rt.createWf("boss", {
		name: "Clean missing-source trash",
		nodes: {
			step: { target: "kai", goal: "Implement trash fix", writeScope: ["trash.ts"] },
			review: { target: "lan", goal: "Review trash fix", readOnly: true },
		},
		edges: "step -> review",
	});
	expect(multi.ok && multi.wfId, multi.message).toBeTruthy();
	const wfId = multi.wfId!;
	expect(readWorkflowLedgerStrict(paths).workflows[wfId]?.parentWfId).toBe(rootWf.wfId);

	await waitUntil(
		() => rt.assignedTasksOf("kai").some((t) => t.state === "active" && t.workflowId === wfId),
		15_000,
		"kai active on step",
	);

	// Transfer running multi-node workflow + kai + lan to department "history" (yuan has no open task of yuan's own).
	const tr = await rt.transferToDepartment({
		department: "history",
		members: ["kai", "lan"],
		workflows: [wfId],
	});
	expect(tr.ok, tr.message).toBe(true);
	expect(readWorkflowLedgerStrict(paths).workflows[wfId]?.owner).toBe("yuan");
	expect(readWorkflowLedgerStrict(paths).workflows[wfId]?.parentWfId).toBe(rootWf.wfId);

	// Release kai: step finishes -> must cleanly dispatch downstream `review` (lan) under yuan instead of blocking on Boss root parentWfId!
	releaseStep!();
	await waitUntil(
		() => readWorkflowLedgerStrict(paths).workflows[wfId]?.status === "awaiting_settlement",
		15_000,
		"transferred multi-node workflow reaches awaiting_settlement after downstream review pass",
	);
	const settledWf = readWorkflowLedgerStrict(paths).workflows[wfId]!;
	expect(settledWf.nodes.review?.state).toBe("passed");
	expect(settledWf.nodes.review?.verdict).toBe("pass");

	// Manager yuan merges workflow into dept-history.
	const mgrSettle = await rt.finishWf("yuan", { wfId, merge: true });
	expect(mgrSettle.ok, mgrSettle.message).toBe(true);

	// Boss merges dept-history into root main -> must NOT leak a `dept-history` entry in pending-worktree-merges.json!
	const rootMerge = await rt.settleWorktree("dept-history", "merge");
	expect(rootMerge.ok, rootMerge.message).toBe(true);
	expect(readPendingWorktreeMergeMarker(paths, "dept-history")).toBeUndefined();
	expect(readFileSync(join(dir, "trash.ts"), "utf8")).toContain("cleaned = true");

	// Also verify legacy self-heal: if a stale `dept-history` marker existed before finishing a department-workspace workflow, archiving clears it.
	const deptWf = await rt.createWf("boss", { target: "history", goal: "Dept task" });
	expect(deptWf.ok && deptWf.wfId, deptWf.message).toBeTruthy();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const live = ledger.workflows[deptWf.wfId!]!;
		live.status = "awaiting_settlement";
		live.nodes.step!.state = "done";
		live.workspace = {
			kind: "department",
			worktreeId: "dept-history",
			path: join(paths.departments, "dept-history", "worktree"),
			branch: "ordon/dept-history",
		};
		markDirty();
	});
	expect(writePendingWorktreeMergeMarker(paths, "dept-history", { mergedAt: Date.now() })).toBe(true);
	const closeDeptWf = await rt.finishWf("boss", { wfId: deptWf.wfId! });
	expect(closeDeptWf.ok, closeDeptWf.message).toBe(true);
	expect(readPendingWorktreeMergeMarker(paths, "dept-history")).toBeUndefined();
});

it("running dept transfer refuses a waiting node that would self-dispatch to the receiving manager until rebound", async () => {
	const dir = freshTemplateRepo("dept-transfer-running-waiting-self-dispatch");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const hired = await rt.hire([
		{ name: "wa", codename: "Ada", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const wf = await rt.createWf("boss", {
		nodes: {
			start: { target: "wa", goal: "Start step", readOnly: true },
			verify: { target: "m1", goal: "Verify step", readOnly: true },
		},
		edges: "start -> verify",
	});
	expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
	const wfId = wf.wfId!;
	await waitUntil(
		() => rt.assignedTasksOf("wa").some((t) => t.state === "active" && t.workflowId === wfId),
		5_000,
		"wa active on start",
	);
	const running = readWorkflowLedgerStrict(paths).workflows[wfId]!;
	expect(running.status).toBe("running");
	expect(running.nodes.start?.state).toBe("running");
	expect(running.nodes.verify?.state).toBe("waiting");

	// 1) Preview must report the self-dispatch conflict instead of silently approving the transfer.
	const preview = await rt.transferToDepartment({
		department: "runtime",
		members: ["wa"],
		workflows: [wfId],
		preview: true,
	});
	expect(preview.ok).toBe(false);
	expect(
		preview.conflicts?.some(
			(c) => c.includes(`Workflow "${wfId}" node "verify"`) && c.includes("cannot dispatch a workflow to itself"),
		),
		JSON.stringify(preview.conflicts),
	).toBe(true);

	// 2) Live transfer must be refused with zero mutations.
	const refused = await rt.transferToDepartment({
		department: "runtime",
		members: ["wa"],
		workflows: [wfId],
	});
	expect(refused.ok).toBe(false);
	expect(refused.message).toContain("Transfer refused");
	expect(loadTeam(paths).members.wa?.department).toBe("");
	expect(readWorkflowLedgerStrict(paths).workflows[wfId]?.owner).toBe("boss");

	// 3) Rebind the waiting node away from the receiving manager -> preview clean and transfer succeeds.
	const rebound = await rt.updateWf("boss", { wfId, nodeId: "verify", target: "wa" });
	expect(rebound.ok, rebound.message).toBe(true);
	const cleanPreview = await rt.transferToDepartment({
		department: "runtime",
		members: ["wa"],
		workflows: [wfId],
		preview: true,
	});
	expect(cleanPreview.ok, cleanPreview.message).toBe(true);
	expect(cleanPreview.message).toContain("Conflicts\n  None");
	const transferred = await rt.transferToDepartment({
		department: "runtime",
		members: ["wa"],
		workflows: [wfId],
	});
	expect(transferred.ok, transferred.message).toBe(true);
	expect(readWorkflowLedgerStrict(paths).workflows[wfId]?.owner).toBe("m1");
});

it("running dept transfer refuses a back-edge-re-enterable node that would self-dispatch to the receiving manager until rebound", async () => {
	const dir = freshTemplateRepo("dept-transfer-running-reenter-self-dispatch");
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async (member) => {
		if (member === "m1") {
			const active = rt.assignedTasksOf("m1").find((t) => t.state === "active");
			if (active) {
				await rt.handleMemberRpc("m1", {
					kind: "deliver",
					requestId: `del-${active.taskId}`,
					generation: 1,
					taskId: active.taskId,
					fields: { summary: "Lead passed", verdict: "pass" },
					body: "Lead passed",
				});
			}
			return { status: "done", text: "done" };
		}
		return new Promise(() => {});
	};

	const hired = await rt.hire([
		{ name: "wa", codename: "Ada", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const wf = await rt.createWf("boss", {
		nodes: {
			lead: { target: "m1", goal: "Lead step", readOnly: true },
			work: { target: "wa", goal: "Work step", readOnly: true },
			done: { target: "wa", goal: "Wrap up", readOnly: true },
		},
		edges: ["lead -> work (pass)", "work -> lead (fail, max=1)", "work -> done (pass)"],
	});
	expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
	const wfId = wf.wfId!;
	await waitUntil(
		() => rt.assignedTasksOf("wa").some((t) => t.state === "active" && t.workflowId === wfId),
		5_000,
		"wa active on work",
	);
	const running = readWorkflowLedgerStrict(paths).workflows[wfId]!;
	expect(running.status).toBe("running");
	expect(running.nodes.lead?.state).toBe("passed");
	expect(running.nodes.work?.state).toBe("running");
	expect(running.edges.some((e) => e.back && e.from === "work" && e.to === "lead")).toBe(true);

	// `lead` is already passed, but the running `work` node can re-enter it via the back-edge under the receiving
	// manager as assigner — report that self-dispatch conflict up front.
	const preview = await rt.transferToDepartment({
		department: "runtime",
		members: ["wa"],
		workflows: [wfId],
		preview: true,
	});
	expect(preview.ok).toBe(false);
	expect(
		preview.conflicts?.some(
			(c) => c.includes(`Workflow "${wfId}" node "lead"`) && c.includes("cannot dispatch a workflow to itself"),
		),
		JSON.stringify(preview.conflicts),
	).toBe(true);

	// Live transfer refused with zero mutations until the re-enterable target is rebound away from `m1`.
	const refused = await rt.transferToDepartment({
		department: "runtime",
		members: ["wa"],
		workflows: [wfId],
	});
	expect(refused.ok).toBe(false);
	expect(refused.message).toContain("Transfer refused");
	expect(loadTeam(paths).members.wa?.department).toBe("");
	expect(readWorkflowLedgerStrict(paths).workflows[wfId]?.owner).toBe("boss");

	const rebound = await rt.updateWf("boss", { wfId, nodeId: "lead", target: "wa" });
	expect(rebound.ok, rebound.message).toBe(true);
	const transferred = await rt.transferToDepartment({
		department: "runtime",
		members: ["wa"],
		workflows: [wfId],
	});
	expect(transferred.ok, transferred.message).toBe(true);
	expect(readWorkflowLedgerStrict(paths).workflows[wfId]?.owner).toBe("m1");
});
