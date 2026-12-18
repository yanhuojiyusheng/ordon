import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createWorkflowTool } from "../../src/tools/boss/workflow.ts";
import { createMemberWorkflowTool } from "../../src/tools/member/workflow.ts";
import { compileAndValidateWorkflowNodes } from "../../src/workflow/graph-types.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("Timed out waiting for condition");
}

function createHarness(dir: string, bossMessages: string[]) {
	const gates = new Map<string, () => void>();
	const promptsByMember = new Map<string, string[]>();
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async (member: string, prompt: string) => {
		const list = promptsByMember.get(member) ?? [];
		list.push(prompt);
		promptsByMember.set(member, list);
		return await new Promise<{ status: "done"; text: string }>((resolve) => {
			gates.set(member, () => resolve({ status: "done", text: "ok" }));
		});
	};
	const deliverAs = (
		memberName: string,
		taskId: string,
		summary: string,
		verdict?: DeliverableVerdict,
		reworkResponse?: string,
	) => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (rt as unknown as {
			delivery: {
				deliverDeliverable: (
					m: typeof sender,
					ev: {
						kind: "deliver";
						generation: number;
						taskId: string;
						expectedVersion?: number;
						fields: { summary: string; verdict?: DeliverableVerdict; reworkResponse?: string };
					},
				) => { ok: boolean; text?: string };
			};
		}).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: {
				summary,
				...(verdict ? { verdict } : {}),
				...(reworkResponse ? { reworkResponse } : {}),
			},
		});
		const done = gates.get(memberName);
		if (done) {
			gates.delete(memberName);
			done();
		}
		return out;
	};
	const waitForTurn = (memberName: string) => waitFor(() => gates.has(memberName));
	return { rt, promptsByMember, deliverAs, waitForTurn };
}

it("compileAndValidateWorkflowNodes enforces static DAG invariants, shorthand expansion, and git push guard", () => {
	const now = Date.now();

	// 1) Duplicate node IDs rejected
	expect(() =>
		compileAndValidateWorkflowNodes(
			[
				{ id: "a", target: "w1", goal: "first" },
				{ id: "a", target: "w1", goal: "second" },
			],
			{ waveId: 1, now },
		),
	).toThrow(/Duplicate/);

	// 2) Reserved ':' or '#' in node id rejected
	expect(() =>
		compileAndValidateWorkflowNodes([{ id: "bad:id", target: "w1", goal: "x" }], { waveId: 1, now }),
	).toThrow(/Invalid workflow node id/);

	// 3) Unknown reference rejected
	expect(() =>
		compileAndValidateWorkflowNodes([{ id: "b", target: "w1", goal: "x", after: ["missing"] }], {
			waveId: 1,
			now,
		}),
	).toThrow(/unknown node\/task/);

	// 4) Forward cycle rejected
	expect(() =>
		compileAndValidateWorkflowNodes(
			[
				{ id: "a", target: "w1", goal: "x", after: ["b"] },
				{ id: "b", target: "w1", goal: "y", after: ["a"] },
			],
			{ waveId: 1, now },
		),
	).toThrow(/cycle/);

	// 5) onFail.rework targeting a non-ancestor work node rejected
	expect(() =>
		compileAndValidateWorkflowNodes(
			[
				{ id: "w1", target: "a", goal: "x" },
				{ id: "w2", target: "b", goal: "y" },
				{
					id: "g1",
					kind: "gate",
					subject: "w1",
					commands: ["echo ok"],
					onFail: { rework: "w2", maxRounds: 2 },
				},
			],
			{ waveId: 1, now },
		),
	).toThrow(/ancestor/);

	// 6) git push inside gate command rejected
	expect(() =>
		compileAndValidateWorkflowNodes(
			[{ id: "w1", target: "a", goal: "x", gate: ["git push origin master"] }],
			{ waveId: 1, now },
		),
	).toThrow(/git push/);

	// 7) Valid inline work.gate + work.eval + maxRework compiles cleanly into work -> gate -> eval
	const compiled = compileAndValidateWorkflowNodes(
		[
			{
				id: "fix-auth",
				target: "w1",
				goal: "fix auth race",
				writeScope: ["src/auth.ts"],
				gate: ["node -e 'process.exit(0)'"],
				eval: { target: "r1", goal: "verify lock order" },
				maxRework: 3,
			},
		],
		{ waveId: 1, now, isReadOnlyTarget: (t) => t === "r1" },
	);
	expect(compiled.order).toEqual(["fix-auth", "fix-auth__gate", "fix-auth__eval"]);
	const gateNode = compiled.nodes[1]!;
	const evalNode = compiled.nodes[2]!;
	expect(gateNode.kind).toBe("gate");
	expect(gateNode.subject).toBe("fix-auth");
	expect(gateNode.onFail).toEqual({ rework: "fix-auth", maxRounds: 3 });
	expect(evalNode.kind).toBe("eval");
	expect(evalNode.after).toEqual([{ from: "fix-auth__gate", condition: "passed", when: "pass" }]);
	expect(evalNode.onFail).toEqual({ rework: "fix-auth", maxRounds: 3 });
});

it("conditional routing + inline gate/eval + bounded auto-rework: silent handoffs, zero intermediate boss noise, single wave READY card", async () => {
	const dir = initGitRepo("steward-wf-cond-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Chen", role: "reviewer", department: "" },
		{ name: "r2", codename: "Lin", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn } = createHarness(dir, bossMessages);
	const wfTool = createWorkflowTool(() => rt);
	const exec = (params: Parameters<typeof wfTool.execute>[1]) =>
		wfTool.execute("wf", params, undefined, undefined, {} as never);

	// Marker file outside the git repo (keeps master clean): missing on attempt 1 (triggers silent auto-rework!), created on attempt 2 (passes!).
	const markerDir = mkdtempSync(join(tmpdir(), "steward-wf-marker-"));
	tmpDirs.push(markerDir);
	const markerPath = join(markerDir, "gate-pass.txt");
	const gateCmd = `test -f ${JSON.stringify(markerPath)}`;

	const created = await exec({
		action: "create",
		name: "audit-and-fix",
		nodes: [
			// Branch A: passes -> fix-a must be skipped
			{ id: "audit-a", kind: "eval", target: "r1", goal: "Check module A" },
			{ id: "fix-a", target: "w1", goal: "Fix module A", after: ["audit-a:fail"] },
			// Branch B: fails -> pipes into fix-b -> gate (fails v1 -> silent auto-rework -> passes v2) -> eval (pass)
			{ id: "audit-b", kind: "eval", target: "r2", goal: "Check module B" },
			{
				id: "fix-b",
				target: "w1",
				goal: "Fix module B",
				after: [{ from: "audit-b", when: "fail", ref: "B1" }],
				gate: [gateCmd],
				eval: { target: "r1", goal: "Verify fix B" },
				maxRework: 2,
			},
		],
	});
	expect(created.isError).toBeUndefined();
	const wfId = created.details!.workflowId!;
	expect(wfId).toMatch(/^wf-/);

	// Wait for both audits to start their turns
	await waitFor(() => {
		const wf = readWorkflowLedger(paths).workflows[wfId];
		return Boolean(wf?.nodes["audit-a"]?.taskId && wf?.nodes["audit-b"]?.taskId);
	});
	await waitForTurn("r1");
	await waitForTurn("r2");
	const wf1 = readWorkflowLedger(paths).workflows[wfId]!;
	expect(bossMessages.length).toBe(0);

	// audit-a returns PASS -> fix-a should be skipped; still silent because audit-b is in flight
	const delA = deliverAs("r1", wf1.nodes["audit-a"]!.taskId!, "Module A is clean", "pass");
	expect(delA.ok).toBe(true);
	await waitFor(() => readWorkflowLedger(paths).workflows[wfId]?.nodes["fix-a"]?.state === "skipped");
	expect(bossMessages.length).toBe(0);

	// audit-b returns FAIL -> fix-b activates silently with [UPSTREAM] pipe referencing audit-b & #B1
	const delB = deliverAs("r2", wf1.nodes["audit-b"]!.taskId!, "Module B has a lock bug", "fail");
	expect(delB.ok).toBe(true);
	await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes["fix-b"]?.taskId));
	await waitForTurn("w1");
	expect(bossMessages.length).toBe(0);
	const fixTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes["fix-b"]!.taskId!;
	const fixTaskText = rt.assignedTasks.get(fixTaskId)?.text ?? "";
	expect(fixTaskText).toContain("[UPSTREAM]");
	expect(fixTaskText).toContain("audit-b");
	expect(fixTaskText).toContain("#B1");

	// fix-b delivers v1 -> gate fails -> SILENT auto-rework 1/2 back to w1 (still 0 boss messages!)
	const delFix1 = deliverAs("w1", fixTaskId, "Attempt 1 fix");
	expect(delFix1.ok).toBe(true);
	await waitFor(() => {
		const n = readWorkflowLedger(paths).workflows[wfId]?.nodes["fix-b"];
		return n?.reworkRoundsUsed === 1 && n?.state === "running";
	});
	await waitForTurn("w1");
	expect(bossMessages.length).toBe(0);

	// Now make a real edit in w1's isolated worktree, create marker file, and deliver v2 -> gate passes -> fix-b__eval dispatches silently to r1
	const fixWt = rt.worktreeOf(fixTaskId);
	expect(fixWt).toBeDefined();
	writeFileSync(join(fixWt!.path, "app.ts"), "export const v = 2;\n", "utf8");
	writeFileSync(markerPath, "ok\n", "utf8");
	const delFix2 = deliverAs("w1", fixTaskId, "Attempt 2 fix with marker", undefined, "Created required gate marker");
	expect(delFix2).toMatchObject({ ok: true });
	await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes["fix-b__eval"]?.taskId));
	await waitForTurn("r1");
	expect(bossMessages).toEqual([]);

	// fix-b__eval returns PASS -> fix-b becomes READY -> wave 1 converges -> Boss gets ONE [WORKFLOW READY] card!
	const evalTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes["fix-b__eval"]!.taskId!;
	const delEval = deliverAs("r1", evalTaskId, "Verified fix B cleanly", "pass");
	expect(delEval.ok).toBe(true);
	await waitFor(() => bossMessages.length === 1);
	expect(bossMessages[0]).toContain(`[WORKFLOW READY] ${wfId}`);
	expect(bossMessages[0]).toContain("fix-b");
	expect(bossMessages[0]).toContain("fix-a · skipped");
	expect(bossMessages[0]).toContain(`finish_task({ taskId: "${fixTaskId}"`);

	// Verify workflow never auto-merged; finish_task squash-merges fix-b cleanly into master and auto-archives the workflow!
	const fin = await rt.finishTask("boss", fixTaskId, { outcome: "done", merge: true });
	expect(fin.ok).toBe(true);
	expect(readWorkflowLedger(paths).workflows[wfId]).toBeUndefined();
	const hist = readWorkflowHistory(paths);
	expect(hist.some((h) => h.id === wfId && h.status === "completed")).toBe(true);
});

it("rework exhaustion immediately wakes boss with [WORKFLOW BLOCKED] and retry recovers cleanly", async () => {
	const dir = initGitRepo("steward-wf-block-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn } = createHarness(dir, bossMessages);

	const markerPath = join(dir, "pass-retry.txt");
	const gateCmd = `test -f ${JSON.stringify(markerPath)}`;

	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: [{ id: "step1", target: "w1", goal: "Do step 1", gate: [gateCmd], maxRework: 1 }],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.step1?.taskId));
	await waitForTurn("w1");
	const taskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.step1!.taskId!;

	// Deliver v1 -> gate fails -> silent rework 1/1
	const d1 = deliverAs("w1", taskId, "v1");
	expect(d1.ok).toBe(true);
	await waitFor(() => readWorkflowLedger(paths).workflows[wfId]?.nodes.step1?.reworkRoundsUsed === 1);
	await waitForTurn("w1");
	expect(bossMessages.length).toBe(0);

	// Deliver v2 (still failing) -> rounds exhausted -> immediate [WORKFLOW BLOCKED]!
	const d2 = deliverAs("w1", taskId, "v2 still failing", undefined, "Tried fixing gate");
	expect(d2).toMatchObject({ ok: true });
	await waitFor(() => bossMessages.some((m) => m.includes("[WORKFLOW BLOCKED]")));
	expect(readWorkflowLedger(paths).workflows[wfId]?.nodes.step1__gate?.state).toBe("blocked");

	// Fix condition and call retry({ resetRounds: true }) -> gate passes -> wave READY!
	writeFileSync(markerPath, "ok\n", "utf8");
	const retried = await rt.handleWorkflowAction("boss", {
		action: "retry",
		workflowId: wfId,
		nodeIds: ["step1__gate"],
		resetRounds: true,
	});
	expect(retried.ok).toBe(true);
	await waitFor(() => readWorkflowLedger(paths).workflows[wfId]?.nodes.step1?.state === "ready");
	await waitFor(() => bossMessages.some((m) => m.includes("[WORKFLOW READY]")));
});

it("live expansion (add) + Pool integration + closeSources + direct-chain authz + department sub-workflow + cancel", async () => {
	const dir = initGitRepo("steward-wf-pool-dept-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "r1", codename: "R1", role: "reviewer", department: "" },
		{ name: "r2", codename: "R2", role: "reviewer", department: "" },
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "eng", manager: "lead" });
	hireMembers(team, paths, [{ name: "dw1", codename: "DW1", role: "worker", department: "eng" }]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs } = createHarness(dir, bossMessages);

	// Form homogeneous pools at boss tier
	const p1 = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(p1.ok).toBe(true);
	const p2 = await rt.handlePoolAction("boss", {
		action: "create",
		name: "reviewers",
		role: "reviewer",
		members: ["r1", "r2"],
	});
	expect(p2.ok).toBe(true);

	// Direct-chain authz: Boss cannot skip sitting manager "lead" to target "dw1"
	const skipRes = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: [{ id: "bad-skip", target: "dw1", goal: "skip manager" }],
	});
	expect(skipRes.ok).toBe(false);

	// Worker cannot call workflow
	const workerRes = await rt.handleWorkflowAction("w1", {
		action: "status",
	});
	expect(workerRes.ok).toBe(false);

	// Wave 1: 2 parallel read-only work nodes targeting reviewers pool -> single join wake-up!
	const wfCreate = await rt.handleWorkflowAction("boss", {
		action: "create",
		name: "live-wave",
		nodes: [
			{ id: "scan-1", target: "reviewers", goal: "Scan module 1", readOnly: true },
			{ id: "scan-2", target: "reviewers", goal: "Scan module 2", readOnly: true },
		],
	});
	expect(wfCreate.ok).toBe(true);
	const wfId = wfCreate.workflowId!;
	await waitFor(() => {
		const wf = readWorkflowLedger(paths).workflows[wfId];
		return Boolean(wf?.nodes["scan-1"]?.taskId && wf?.nodes["scan-2"]?.taskId);
	});
	const wfWave1 = readWorkflowLedger(paths).workflows[wfId]!;
	const scan1Task = wfWave1.nodes["scan-1"]!.taskId!;
	const scan2Task = wfWave1.nodes["scan-2"]!.taskId!;
	const scan1Who = rt.assignedTasks.get(scan1Task)!.target;
	const scan2Who = rt.assignedTasks.get(scan2Task)!.target;

	// Deliver scan-1 -> silent (scan-2 still running!)
	deliverAs(scan1Who, scan1Task, "Found issue 1");
	await waitFor(() => readWorkflowLedger(paths).workflows[wfId]?.nodes["scan-1"]?.state === "passed");
	expect(bossMessages.length).toBe(0);

	// Deliver scan-2 -> wave 1 converges -> single [WORKFLOW READY] wake-up!
	deliverAs(scan2Who, scan2Task, "Found issue 2");
	await waitFor(() => bossMessages.length === 1);
	expect(bossMessages[0]).toContain("wave 1 · 2/2 converged");

	// Wave 2: live `add` consuming scan-1 & scan-2 -> auto-closes read-only pending_review sources!
	const wfAdd = await rt.handleWorkflowAction("boss", {
		action: "add",
		workflowId: wfId,
		closeSources: true,
		nodes: [
			{
				id: "patch-1",
				target: "fixers",
				goal: "Patch issue 1",
				after: ["scan-1:delivered"],
				eval: { target: "reviewers", goal: "Review patch 1" },
			},
			{
				id: "patch-2",
				target: "fixers",
				goal: "Patch issue 2",
				after: ["scan-2:delivered"],
			},
		],
	});
	expect(wfAdd.ok).toBe(true);
	expect(rt.assignedTasks.has(scan1Task)).toBe(false);
	expect(rt.assignedTasks.has(scan2Task)).toBe(false);

	// Check wait barrier sees active workflow in flight
	expect(rt.hasActiveWorkflowForOwner("boss", wfId)).toBe(true);

	// Department manager isomorphic sub-workflow + member tool wiring check
	const memberTool = createMemberWorkflowTool(1, () => true, async () => ({ ok: true, text: "ok" }));
	expect(memberTool.name).toBe("workflow");

	const deptWf = await rt.handleWorkflowAction("lead", {
		action: "create",
		name: "eng-subflow",
		nodes: [{ id: "eng-step", target: "dw1", goal: "Build eng feature" }],
	});
	expect(deptWf.ok).toBe(true);
	const deptWfId = deptWf.workflowId!;
	expect(readWorkflowLedger(paths).workflows[deptWfId]?.ownerDepartment).toBe("eng");

	// Cancel cancels active nodes + underlying tasks and archives the workflow
	const cancelled = await rt.handleWorkflowAction("lead", {
		action: "cancel",
		workflowId: deptWfId,
		reason: "scope changed",
	});
	expect(cancelled.ok).toBe(true);
	expect(readWorkflowLedger(paths).workflows[deptWfId]).toBeUndefined();
	expect(readWorkflowHistory(paths).some((h) => h.id === deptWfId && h.status === "cancelled")).toBe(true);

	// Clean up boss workflow as well
	const cancelBoss = await rt.handleWorkflowAction("boss", { action: "cancel", workflowId: wfId });
	expect(cancelBoss.ok).toBe(true);
	expect(existsSync(paths.workflowHistory)).toBe(true);
});
