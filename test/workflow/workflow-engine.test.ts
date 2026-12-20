import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createWorkflowTool } from "../../src/tools/boss/workflow.ts";
import { createMemberWorkflowTool } from "../../src/tools/member/workflow.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { handleWorkflowActionForHost, onWorkflowTaskDeliveredForHost, type WorkflowEngineHooks } from "../../src/workflow/graph-engine.ts";
import { compileWorkflowGraph } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";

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
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done"; text: string }>((resolve) => {
			gates.set(member, () => resolve({ status: "done", text: "ok" }));
		});
	const deliverAs = (
		memberName: string,
		taskId: string,
		summary: string,
		verdict?: DeliverableVerdict,
		reworkResponse?: string,
	) => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (
			rt as unknown as {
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
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary, ...(verdict ? { verdict } : {}), ...(reworkResponse ? { reworkResponse } : {}) },
		});
		const done = gates.get(memberName);
		if (done) {
			gates.delete(memberName);
			done();
		}
		return out;
	};
	const waitForTurn = (memberName: string) => waitFor(() => gates.has(memberName));
	const node = (wfId: string, id: string) => readWorkflowLedger(stewardPaths(dir)).workflows[wfId]?.nodes[id];
	return { rt, deliverAs, waitForTurn, node };
}

it("conditional branches, safe default return, in-place loop rework, and subject inheritance stay silent until one READY card", async () => {
	const dir = initGitRepo("steward-wf2-cond-");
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
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);
	const wfTool = createWorkflowTool(() => rt);
	const exec = (params: Parameters<typeof wfTool.execute>[1]) => wfTool.execute("wf", params, undefined, undefined, {} as never);

	const markerDir = mkdtempSync(join(tmpdir(), "steward-wf2-marker-"));
	tmpDirs.push(markerDir);
	const markerPath = join(markerDir, "gate-pass.txt");

	const created = await exec({
		action: "create",
		name: "audit-and-fix",
		nodes: {
			"audit-a": { target: "r1", goal: "Check module A" },
			"fix-a": { target: "w1", goal: "Fix module A" },
			"audit-b": { target: "r2", goal: "Check module B" },
			"fix-b": { target: "w1", goal: "Fix module B" },
			check: { run: [`test -f ${JSON.stringify(markerPath)}`] },
			verify: { target: "r1", goal: "Verify fix B" },
		},
		edges: ["audit-a -> fix-a (fail)", "audit-b#B1 -> fix-b (fail)", "fix-b -> check -> verify", "check -> fix-b (fail, max=2)"],
	});
	expect(created.isError).toBeUndefined();
	const wfId = created.details!.workflowId!;
	const createText = created.content[0]?.type === "text" ? created.content[0].text : "";
	expect(createText).toContain("owner → audit-a, audit-b");
	expect(createText).toContain("─fail↺ fix-b 0/2");
	expect(createText).toContain("─pass→ owner (default)");

	await waitFor(() => Boolean(node(wfId, "audit-a")?.taskId && node(wfId, "audit-b")?.taskId));
	await waitForTurn("r1");
	await waitForTurn("r2");

	// audit-a passes: fix-a receives a null token and is skipped; audit-a returns to owner by default.
	expect(deliverAs("r1", node(wfId, "audit-a")!.taskId!, "Module A is clean", "pass").ok).toBe(true);
	await waitFor(() => node(wfId, "fix-a")?.state === "skipped");
	expect(bossMessages).toEqual([]);

	// audit-b fails: fix-b starts silently with the upstream pipe and #B1 slice.
	expect(deliverAs("r2", node(wfId, "audit-b")!.taskId!, "Module B has a lock bug", "fail").ok).toBe(true);
	await waitFor(() => Boolean(node(wfId, "fix-b")?.taskId));
	await waitForTurn("w1");
	const fixTaskId = node(wfId, "fix-b")!.taskId!;
	const fixText = rt.assignedTasks.get(fixTaskId)?.text ?? "";
	expect(fixText).toContain("[UPSTREAM]");
	expect(fixText).toContain("audit-b");
	expect(fixText).toContain("#B1");

	// v1 fails the run node -> in-place rework through the back-edge (same task, same worktree), still silent.
	expect(deliverAs("w1", fixTaskId, "Attempt 1").ok).toBe(true);
	await waitFor(() => {
		const wf = readWorkflowLedger(paths).workflows[wfId];
		const loop = wf?.edges.find((e) => e.from === "check" && e.to === "fix-b");
		return Boolean(loop && wf?.edgeStates[loop.id]?.runs === 1 && wf.nodes["fix-b"]?.state === "running");
	});
	await waitForTurn("w1");
	expect(node(wfId, "fix-b")!.taskId).toBe(fixTaskId);
	expect(bossMessages).toEqual([]);

	// v2 passes the run (executed inside the inherited worktree) -> verify gets the subject block.
	const fixWt = rt.worktreeOf(fixTaskId);
	expect(fixWt).toBeDefined();
	writeFileSync(join(fixWt!.path, "app.ts"), "export const v = 2;\n", "utf8");
	writeFileSync(markerPath, "ok\n", "utf8");
	expect(deliverAs("w1", fixTaskId, "Attempt 2", undefined, "Created marker")).toMatchObject({ ok: true });
	await waitFor(() => Boolean(node(wfId, "verify")?.taskId));
	await waitForTurn("r1");
	const verifyText = rt.assignedTasks.get(node(wfId, "verify")!.taskId!)?.text ?? "";
	expect(verifyText).toContain("[SUBJECT] fix-b");
	expect(verifyText).toContain("verdict");
	expect(bossMessages).toEqual([]);

	// verify passes -> graph quiescent -> exactly one consolidated READY card.
	expect(deliverAs("r1", node(wfId, "verify")!.taskId!, "Verified", "pass").ok).toBe(true);
	await waitFor(() => bossMessages.length === 1);
	expect(bossMessages[0]).toContain(`[WORKFLOW READY] ${wfId}`);
	expect(bossMessages[0]).toContain("⊘ fix-a");
	expect(bossMessages[0]).toContain(`finish_task({ taskId: "${fixTaskId}", merge: true })`);
	expect(rt.hasActiveWorkflowForOwner("boss", wfId)).toBe(false);

	// The engine never merged; finish_task merges and the finished graph archives itself.
	const fin = await rt.finishTask("boss", fixTaskId, { outcome: "done", merge: true });
	expect(fin.ok).toBe(true);
	await waitFor(() => readWorkflowLedger(paths).workflows[wfId] === undefined);
	expect(readWorkflowHistory(paths).some((h) => h.id === wfId && h.status === "completed")).toBe(true);
});

it("loop exhaustion blocks with one urgent card and retry with resetRounds recovers", async () => {
	const dir = initGitRepo("steward-wf2-block-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);
	const markerPath = join(dir, "pass-retry.txt");

	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { step1: { target: "w1", goal: "Do step 1" }, check: { run: [`test -f ${JSON.stringify(markerPath)}`] } },
		edges: ["step1 -> check", "check -> step1 (fail, max=1)"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => Boolean(node(wfId, "step1")?.taskId));
	await waitForTurn("w1");
	const taskId = node(wfId, "step1")!.taskId!;

	expect(deliverAs("w1", taskId, "v1").ok).toBe(true);
	await waitFor(() => node(wfId, "step1")?.state === "running" && node(wfId, "check")?.state === "waiting");
	await waitForTurn("w1");
	expect(bossMessages).toEqual([]);

	expect(deliverAs("w1", taskId, "v2 still failing", undefined, "Tried again")).toMatchObject({ ok: true });
	await waitFor(() => bossMessages.some((m) => m.includes("[WORKFLOW BLOCKED]")));
	expect(node(wfId, "check")?.state).toBe("blocked");
	expect(node(wfId, "check")?.blockReason).toContain("loop limit reached on check -> step1 (1/1)");
	expect(bossMessages.filter((m) => m.includes("[WORKFLOW BLOCKED]"))).toHaveLength(1);

	writeFileSync(markerPath, "ok\n", "utf8");
	const retried = await rt.handleWorkflowAction("boss", {
		action: "retry",
		workflowId: wfId,
		nodeIds: ["check"],
		resetRounds: true,
	});
	expect(retried.ok).toBe(true);
	await waitFor(() => node(wfId, "check")?.state === "passed");
	await waitFor(() => bossMessages.some((m) => m.includes("[WORKFLOW READY]")));
	expect(node(wfId, "step1")?.state).toBe("pending_review");
});

it("retry holds a node whose previous task is still active instead of dispatching a duplicate task", async () => {
	const dir = initGitRepo("steward-wf2-retry-active-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);
	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { step: { target: "w1", goal: "Do step" } },
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => Boolean(node(wfId, "step")?.taskId));
	await waitForTurn("w1");
	const firstTask = node(wfId, "step")!.taskId!;
	expect(rt.assignedTasks.get(firstTask)?.state).toBe("active");

	// Simulate a blocked node still pointing at its live task (the retry path that previously dispatched a fresh duplicate).
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const n = ledger.workflows[wfId]?.nodes.step;
		if (!n) return;
		n.state = "blocked";
		n.blockReason = "simulated blocked while task active";
		markDirty();
	});

	const retried = await rt.handleWorkflowAction("boss", { action: "retry", workflowId: wfId, nodeIds: ["step"] });
	expect(retried.ok).toBe(true);
	expect(node(wfId, "step")?.state).toBe("waiting");
	expect(node(wfId, "step")?.taskId).toBe(firstTask);
	expect(node(wfId, "step")?.holdReason).toContain(`waits for active task ${firstTask}`);
	expect([...rt.assignedTasks.values()].filter((r) => r.workflowId === wfId).map((r) => r.taskId)).toEqual([firstTask]);

	// Once the old task settles, the held node activates exactly one fresh task and records the old one in history.
	expect(deliverAs("w1", firstTask, "v1").ok).toBe(true);
	await waitFor(() => rt.assignedTasks.get(firstTask)?.state === "pending_review");
	expect((await rt.finishTask("boss", firstTask, { outcome: "done", wrapUpWaitMs: 0 })).ok).toBe(true);
	await waitFor(() => Boolean(node(wfId, "step")?.taskId) && node(wfId, "step")!.taskId !== firstTask);
	const secondTask = node(wfId, "step")!.taskId!;
	expect(node(wfId, "step")?.historyTaskIds).toContain(firstTask);
	expect([...rt.assignedTasks.values()].filter((r) => r.workflowId === wfId).map((r) => r.taskId)).toEqual([secondTask]);
});

it("owner checkpoints pause without self-deadlock and resume drives a fresh macro round on the merged HEAD", async () => {
	const dir = initGitRepo("steward-wf2-macro-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);

	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { fix: { target: "w1", goal: "Bump the version constant" }, land: { owner: true, goal: "Merge, then decide" } },
		edges: ["fix -> land", "land -> fix (continue, max=2)", "land -> owner (done)"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;

	// Round 1
	await waitFor(() => Boolean(node(wfId, "fix")?.taskId));
	await waitForTurn("w1");
	const round1 = node(wfId, "fix")!.taskId!;
	writeFileSync(join(rt.worktreeOf(round1)!.path, "app.ts"), "export const v = 2;\n", "utf8");
	expect(deliverAs("w1", round1, "Round 1").ok).toBe(true);
	await waitFor(() => bossMessages.some((m) => m.includes("[WORKFLOW CHECKPOINT]")));
	expect(node(wfId, "land")?.state).toBe("paused");
	expect(bossMessages[0]).toContain(`nodeId: "land", branch: "continue" | "done" | "end"`);
	expect(bossMessages[0]).toContain(`finish_task({ taskId: "${round1}", merge: true })`);
	// Paused at the owner's own checkpoint: nothing executes, so wait() must not be armed on it.
	expect(rt.hasActiveWorkflowForOwner("boss", wfId)).toBe(false);

	expect((await rt.finishTask("boss", round1, { outcome: "done", merge: true })).ok).toBe(true);
	await waitFor(() => node(wfId, "fix")?.state === "merged");
	expect(readFileSync(join(dir, "app.ts"), "utf8")).toContain("v = 2");

	const ambiguous = await rt.handleWorkflowAction("boss", { action: "resume", workflowId: wfId });
	expect(ambiguous.ok).toBe(false);
	expect(ambiguous.message).toContain('"continue" | "done" | "end"');

	// Round 2: the back-edge re-enters fix with a fresh task cut from the merged HEAD.
	const resumed = await rt.handleWorkflowAction("boss", {
		action: "resume",
		workflowId: wfId,
		branch: "continue",
		note: "Now bump it to 3",
	});
	expect(resumed.ok).toBe(true);
	expect(resumed.message).toContain("activated: fix");
	await waitFor(() => Boolean(node(wfId, "fix")?.taskId && node(wfId, "fix")!.taskId !== round1));
	await waitForTurn("w1");
	const round2 = node(wfId, "fix")!.taskId!;
	expect(node(wfId, "fix")?.historyTaskIds).toEqual([round1]);
	expect(rt.assignedTasks.get(round2)?.text ?? "").toContain("Now bump it to 3");
	expect(readFileSync(join(rt.worktreeOf(round2)!.path, "app.ts"), "utf8")).toContain("v = 2");

	writeFileSync(join(rt.worktreeOf(round2)!.path, "app.ts"), "export const v = 3;\n", "utf8");
	expect(deliverAs("w1", round2, "Round 2").ok).toBe(true);
	await waitFor(() => bossMessages.filter((m) => m.includes("[WORKFLOW CHECKPOINT]")).length === 2);
	expect((await rt.finishTask("boss", round2, { outcome: "done", merge: true })).ok).toBe(true);
	await waitFor(() => node(wfId, "fix")?.state === "merged");

	const ended = await rt.handleWorkflowAction("boss", { action: "resume", workflowId: wfId, branch: "done" });
	expect(ended.ok).toBe(true);
	expect(ended.message).toContain("finished and was archived");
	expect(readWorkflowHistory(paths).some((h) => h.id === wfId && h.status === "completed")).toBe(true);
});

it("compiler refusals surface through the tool, diamond joins never deadlock, live add, pools, departments, and cancel", async () => {
	const dir = initGitRepo("steward-wf2-pool-dept-");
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
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);
	expect((await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1", "w2"] })).ok).toBe(true);
	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "reviewers", role: "reviewer", members: ["r1", "r2"] })).ok,
	).toBe(true);

	// Direct-chain authz and role gate.
	expect((await rt.handleWorkflowAction("boss", { action: "create", nodes: { bad: { target: "dw1", goal: "skip" } } })).ok).toBe(false);
	expect((await rt.handleWorkflowAction("w1", { action: "status" })).ok).toBe(false);

	// Static compiler refusals (typo hint, unbounded loop) write nothing.
	const typo = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { split: { run: ["false"] }, join: { target: "reviewers", goal: "Join" } },
		edges: ["split -> jion"],
	});
	expect(typo.ok).toBe(false);
	expect(typo.message).toContain('Did you mean "join"?');
	const unbounded = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { fix: { target: "fixers", goal: "Fix" }, check: { run: ["true"] } },
		edges: ["fix -> check", "check -> fix (fail)"],
	});
	expect(unbounded.ok).toBe(false);
	expect(unbounded.message).toContain("Unbounded loop");
	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);

	// Diamond: split fails -> a gets a null token, b runs, join still activates.
	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		name: "diamond",
		nodes: {
			split: { run: ["false"] },
			a: { target: "reviewers", goal: "Branch A" },
			b: { target: "reviewers", goal: "Branch B" },
			join: { target: "reviewers", goal: "Join both branches" },
		},
		edges: ["split -> a (pass)", "split -> b (fail)", "a -> join", "b -> join"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => node(wfId, "a")?.state === "skipped" && Boolean(node(wfId, "b")?.taskId));
	expect(rt.hasActiveWorkflowForOwner("boss", wfId)).toBe(true);

	// Live add while join is still waiting: a downstream write node on the worker pool.
	const added = await rt.handleWorkflowAction("boss", {
		action: "add",
		workflowId: wfId,
		nodes: { patch: { target: "fixers", goal: "Apply the joined plan" } },
		edges: ["join -> patch"],
	});
	expect(added.ok).toBe(true);
	expect(added.message).toContain("patch");

	const bTask = node(wfId, "b")!.taskId!;
	const bWho = rt.assignedTasks.get(bTask)!.target;
	await waitForTurn(bWho);
	expect(deliverAs(bWho, bTask, "Branch B findings", "pass").ok).toBe(true);
	await waitFor(() => Boolean(node(wfId, "join")?.taskId));
	const joinTask = node(wfId, "join")!.taskId!;
	const joinWho = rt.assignedTasks.get(joinTask)!.target;
	await waitForTurn(joinWho);
	expect(deliverAs(joinWho, joinTask, "Joined plan", "pass").ok).toBe(true);
	await waitFor(() => Boolean(node(wfId, "patch")?.taskId));
	expect(bossMessages).toEqual([]);

	// Department manager runs an isomorphic graph inside its own department.
	const memberTool = createMemberWorkflowTool(1, () => true, async () => ({ ok: true, text: "ok" }));
	expect(memberTool.name).toBe("workflow");
	const deptWf = await rt.handleWorkflowAction("lead", {
		action: "create",
		name: "eng-subflow",
		nodes: { "eng-step": { target: "dw1", goal: "Build eng feature" } },
	});
	expect(deptWf.ok).toBe(true);
	expect(readWorkflowLedger(paths).workflows[deptWf.workflowId!]?.ownerDepartment).toBe("eng");
	const deptCancel = await rt.handleWorkflowAction("lead", { action: "cancel", workflowId: deptWf.workflowId!, reason: "scope changed" });
	expect(deptCancel.ok).toBe(true);
	expect(readWorkflowLedger(paths).workflows[deptWf.workflowId!]).toBeUndefined();

	const cancelled = await rt.handleWorkflowAction("boss", { action: "cancel", workflowId: wfId });
	expect(cancelled.ok).toBe(true);
	const history = readWorkflowHistory(paths);
	expect(history.some((h) => h.id === wfId && h.status === "cancelled")).toBe(true);
	expect(history.some((h) => h.id === deptWf.workflowId && h.status === "cancelled")).toBe(true);
	expect(existsSync(paths.workflowHistory)).toBe(true);
});

it("workflow create validates parentTaskId existence and ownership before storing the graph", async () => {
	const dir = initGitRepo("steward-wf2-parent-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "eng", manager: "lead" });
	hireMembers(team, paths, [{ name: "dw1", codename: "DW1", role: "worker", department: "eng" }]);
	saveTeam(paths, team);
	const { rt } = createHarness(dir, []);

	const leadParent = await rt.createTask("lead", "Workflow parent", "boss");
	const otherParent = await rt.createTask("w1", "Other parent", "boss");
	const workflowsBefore = Object.keys(readWorkflowLedger(paths).workflows).length;

	const missing = await rt.handleWorkflowAction("lead", {
		action: "create",
		parentTaskId: "t-missing-parent",
		nodes: { step: { target: "dw1", goal: "Do step" } },
	});
	expect(missing.ok).toBe(false);
	expect(missing.message).toContain("Parent task not found: t-missing-parent");
	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(workflowsBefore);

	const cross = await rt.handleWorkflowAction("lead", {
		action: "create",
		parentTaskId: otherParent.taskId,
		nodes: { step: { target: "dw1", goal: "Do step" } },
	});
	expect(cross.ok).toBe(false);
	expect(cross.message).toContain("is not one of your tasks");
	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(workflowsBefore);

	const created = await rt.handleWorkflowAction("lead", {
		action: "create",
		parentTaskId: leadParent.taskId,
		nodes: { step: { target: "dw1", goal: "Do step" } },
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.workflowId!;
	expect(readWorkflowLedger(paths).workflows[wfId]?.parentTaskId).toBe(leadParent.taskId);
	await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.step?.taskId));
	const nodeTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
	const nodeTask = readTaskLedger(paths).get(nodeTaskId)!;
	expect(nodeTask.parentTaskId).toBe(leadParent.taskId);
	expect(nodeTask.rootTaskId).toBe(leadParent.rootTaskId ?? leadParent.taskId);

	const cancelled = await rt.handleWorkflowAction("lead", { action: "cancel", workflowId: wfId });
	expect(cancelled.ok).toBe(true);
});

it("a downstream write node holds until its upstream write node merges, then starts from the merged HEAD", async () => {
	const dir = initGitRepo("steward-wf2-hold-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);
	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { schema: { target: "w1", goal: "Change the schema" }, api: { target: "w2", goal: "Adapt the API" } },
		edges: ["schema -> api"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => Boolean(node(wfId, "schema")?.taskId));
	await waitForTurn("w1");
	const schemaTask = node(wfId, "schema")!.taskId!;
	writeFileSync(join(rt.worktreeOf(schemaTask)!.path, "app.ts"), "export const v = 42;\n", "utf8");
	expect(deliverAs("w1", schemaTask, "Schema changed").ok).toBe(true);

	await waitFor(() => bossMessages.some((m) => m.includes("[WORKFLOW READY]")));
	expect(node(wfId, "api")?.state).toBe("waiting");
	expect(node(wfId, "api")?.holdReason).toContain(`waits for merge of schema (${schemaTask})`);
	expect(bossMessages[0]).toContain("Held: api");

	expect((await rt.finishTask("boss", schemaTask, { outcome: "done", merge: true })).ok).toBe(true);
	await waitFor(() => Boolean(node(wfId, "api")?.taskId));
	await waitForTurn("w2");
	const apiTask = node(wfId, "api")!.taskId!;
	expect(readFileSync(join(rt.worktreeOf(apiTask)!.path, "app.ts"), "utf8")).toContain("v = 42");
	expect(rt.assignedTasks.get(apiTask)?.text ?? "").toContain("schema");
});

it("pruning an unreferenced pending upstream worktree releases downstream merge holds", async () => {
	const dir = initGitRepo("steward-wf2-prune-hold-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);
	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { schema: { target: "w1", goal: "Inspect the schema" }, api: { target: "w2", goal: "Adapt the API" } },
		edges: ["schema -> api"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => Boolean(node(wfId, "schema")?.taskId));
	await waitForTurn("w1");
	const schemaTask = node(wfId, "schema")!.taskId!;

	// Delivering an empty worktree leaves it clean, so the supervisor may prune it once the task is no longer executing.
	expect(deliverAs("w1", schemaTask, "No edits needed").ok).toBe(true);
	const pendingTasks = (rt as unknown as { pending: Set<string> }).pending;
	await waitFor(
		() =>
			node(wfId, "schema")?.state === "pending_review" &&
			!pendingTasks.has(schemaTask) &&
			node(wfId, "api")?.holdReason?.includes(`waits for merge of schema (${schemaTask})`) === true,
	);

	const pruned = rt.pruneWorktrees({ pruneOrphanBranches: false });
	expect(pruned.ok).toBe(true);
	expect(pruned.prunedIds).toContain(schemaTask);
	expect(rt.worktreeOf(schemaTask)).toBeUndefined();

	await waitFor(() => Boolean(node(wfId, "api")?.taskId));
	await waitForTurn("w2");
	expect(node(wfId, "schema")?.state).toBe("done");
	expect(rt.assignedTasks.get(node(wfId, "api")!.taskId!)?.text ?? "").toContain("schema");
});

it("closing an unmerged write node records done instead of merged and holds downstream write nodes until boss merges", async () => {
	const dir = initGitRepo("steward-wf2-unmerged-close-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
		{ name: "bw", codename: "Bo", role: "worker", department: "" },
	]);
	createDepartment(team, paths, { name: "eng", manager: "lead" });
	hireMembers(team, paths, [
		{ name: "dw1", codename: "Ada", role: "worker", department: "eng" },
		{ name: "dw2", codename: "Lin", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);

	// Case 1: boss drops an isolated worktree unmerged and closes the task -> archived state is "done", never "merged".
	const droppedWf = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: { spike: { target: "bw", goal: "Throwaway spike" } },
	});
	expect(droppedWf.ok).toBe(true);
	const dropWfId = droppedWf.workflowId!;
	await waitFor(() => Boolean(node(dropWfId, "spike")?.taskId));
	await waitForTurn("bw");
	const spikeTask = node(dropWfId, "spike")!.taskId!;
	writeFileSync(join(rt.worktreeOf(spikeTask)!.path, "app.ts"), "export const v = 0;\n", "utf8");
	expect(deliverAs("bw", spikeTask, "Spike finished").ok).toBe(true);
	const pendingTasks = (rt as unknown as { pending: Set<string> }).pending;
	await waitFor(() => node(dropWfId, "spike")?.state === "pending_review" && !pendingTasks.has(spikeTask));
	expect((await rt.settleWorktree(spikeTask, "drop", { force: true, wrapUpWaitMs: 0 })).ok).toBe(true);
	expect((await rt.finishTask("boss", spikeTask, { outcome: "done", wrapUpWaitMs: 0 })).ok).toBe(true);
	await waitFor(() => readWorkflowLedger(paths).workflows[dropWfId] === undefined);
	const archived = readWorkflowHistory(paths).find((h) => h.id === dropWfId);
	expect(archived?.nodeSummary.find((n) => n.id === "spike")?.state).toBe("done");

	// Case 2: manager closes a root-based worker worktree (`!parentTaskId`); it stays unmerged on disk until boss merges.
	const created = await rt.handleWorkflowAction("lead", {
		action: "create",
		nodes: { schema: { target: "dw1", goal: "Draft schema" }, api: { target: "dw2", goal: "Build API on schema" } },
		edges: ["schema -> api"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => Boolean(node(wfId, "schema")?.taskId));
	await waitForTurn("dw1");
	const schemaTask = node(wfId, "schema")!.taskId!;
	const schemaWt = rt.worktreeOf(schemaTask)!;
	writeFileSync(join(schemaWt.path, "app.ts"), "export const v = 99;\n", "utf8");
	expect(deliverAs("dw1", schemaTask, "Schema drafted").ok).toBe(true);
	await waitFor(() => node(wfId, "schema")?.state === "pending_review" && !pendingTasks.has(schemaTask));

	const wtIndexPath = join(paths.root, "worktree-index", `${schemaTask}.json`);
	const wtIndex = JSON.parse(readFileSync(wtIndexPath, "utf8")) as Record<string, unknown>;
	const rootBranch = execFileSync("git", ["branch", "--show-current"], { cwd: dir, encoding: "utf8" }).trim();
	wtIndex.base = rootBranch;
	delete wtIndex.parentTaskId;
	delete wtIndex.parentPath;
	writeFileSync(wtIndexPath, JSON.stringify(wtIndex), "utf8");

	expect((await rt.finishTask("lead", schemaTask, { outcome: "done", wrapUpWaitMs: 0 })).ok).toBe(true);
	await waitFor(() => node(wfId, "schema")?.state === "done");
	expect(node(wfId, "api")?.state).toBe("waiting");
	expect(node(wfId, "api")?.taskId).toBeUndefined();
	expect(node(wfId, "api")?.holdReason).toContain(`waits for merge of schema (${schemaTask})`);

	expect((await rt.settleWorktree(schemaTask, "merge", { wrapUpWaitMs: 0 })).ok).toBe(true);
	await waitFor(() => node(wfId, "schema")?.state === "merged" && Boolean(node(wfId, "api")?.taskId));
	await waitForTurn("dw2");
	expect(readFileSync(join(dir, "app.ts"), "utf8")).toContain("v = 99");
	expect((await rt.handleWorkflowAction("lead", { action: "cancel", workflowId: wfId })).ok).toBe(true);
});

it("pre-binds agent taskId before dispatch so instant synchronous delivery and explorer auto-close never strand running nodes", async () => {
	const dir = initGitRepo("steward-wf2-fast-deliver-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "e1", codename: "Scout", role: "explorer", department: "" },
		{ name: "r1", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, node } = createHarness(dir, bossMessages);
	rt.pool.runTask = async (member: string) => {
		const open = [...rt.assignedTasks.values()].find((rec) => rec.target === member && rec.state === "active");
		if (open) {
			const sender = rt.reload().members[member]!;
			(
				rt as unknown as {
					delivery: {
						deliverDeliverable: (
							m: typeof sender,
							ev: {
								kind: "deliver";
								generation: number;
								taskId: string;
								expectedVersion: number;
								fields: { summary: string; verdict: "pass" | "fail" };
							},
						) => { ok: boolean };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId: open.taskId,
				expectedVersion: 1,
				fields: { summary: `Instant pass from ${member}`, verdict: "pass" },
			});
		}
		return { status: "done", text: "ok" };
	};

	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		name: "instant-chain",
		nodes: {
			probe: { target: "e1", goal: "Instant explorer probe" },
			verify: { target: "r1", goal: "Instant reviewer check" },
		},
		edges: ["probe -> verify"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => readWorkflowLedger(paths).workflows[wfId] === undefined);
	const archived = readWorkflowHistory(paths).find((h) => h.id === wfId);
	expect(archived?.status).toBe("completed");
	expect(archived?.nodeSummary.find((n) => n.id === "probe")?.state).toBe("passed");
	expect(archived?.nodeSummary.find((n) => n.id === "verify")?.state).toBe("passed");
	expect(node(wfId, "probe")).toBeUndefined();
});

it("pipes full upstream deliverable content and file path during in-place loop rework", async () => {
	const dir = initGitRepo("steward-wf2-rework-pipe-full-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const { rt, deliverAs, waitForTurn, node } = createHarness(dir, bossMessages);
	const created = await rt.handleWorkflowAction("boss", {
		action: "create",
		nodes: {
			fix: { target: "w1", goal: "Implement feature" },
			review: { target: "r1", goal: "Audit implementation" },
		},
		edges: ["fix -> review", "review -> fix (fail, max=2, pipe=full)"],
	});
	expect(created.ok).toBe(true);
	const wfId = created.workflowId!;
	await waitFor(() => Boolean(node(wfId, "fix")?.taskId));
	await waitForTurn("w1");
	const fixTaskId = node(wfId, "fix")!.taskId!;
	expect(deliverAs("w1", fixTaskId, "Initial implementation").ok).toBe(true);

	await waitFor(() => Boolean(node(wfId, "review")?.taskId));
	await waitForTurn("r1");
	const reviewTaskId = node(wfId, "review")!.taskId!;
	const detailedTailMarker = "DETAILED_REVIEW_TAIL_MARKER_BEYOND_420_CHARS";
	const longReviewSummary = `Changes Required: ${"detailed audit finding ".repeat(28)}${detailedTailMarker}`;
	expect(deliverAs("r1", reviewTaskId, longReviewSummary, "fail").ok).toBe(true);

	await waitFor(() => node(wfId, "fix")?.state === "running" && node(wfId, "fix")?.activations === 2);
	await waitForTurn("w1");
	const reworkPrompt = rt.assignedTasks.get(fixTaskId)?.lastReworkText ?? "";
	expect(reworkPrompt).toContain("[UPSTREAM]");
	expect(reworkPrompt).toContain("output:");
	expect(reworkPrompt).toContain(detailedTailMarker);
	expect(reworkPrompt).toContain("deliverable:");
	expect((await rt.handleWorkflowAction("boss", { action: "cancel", workflowId: wfId })).ok).toBe(true);
});

function activeWorkflowFixture(paths: ReturnType<typeof stewardPaths>, wfId: string): void {
	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = {
			version: 2,
			id: wfId,
			owner: "boss",
			ownerDepartment: "",
			status: "active",
			nodes: {},
			nodeOrder: [],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 0,
			createdAt: now,
			updatedAt: now,
		};
		markDirty();
	});
}

function readOnlySourceTask(taskId: string): AssignedTaskRecord {
	return {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "Read-only audit",
		state: "pending_review",
		reportedDone: true,
		readOnly: true,
		reportPath: "",
		createdAt: Date.now(),
	} as unknown as AssignedTaskRecord;
}

it("workflow add does not close a consumed source task when the locked recompile fails", async () => {
	const dir = initGitRepo("steward-wf2-add-recompile-fail-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const wfId = "wf-add-recompile-fail";
	activeWorkflowFixture(paths, wfId);
	const sourceId = "t-readonly-source";
	const source = readOnlySourceTask(sourceId);
	const assignedTasks = new Map<string, AssignedTaskRecord>([[sourceId, source]]);
	const originalGet = assignedTasks.get.bind(assignedTasks);
	let raced = false;
	assignedTasks.get = (taskId: string) => {
		const rec = originalGet(taskId);
		if (!raced && taskId === sourceId) {
			raced = true;
			// Simulate a concurrent cancellation between preview compile and the locked recompile.
			mutateWorkflowLedger(paths, (ledger, markDirty) => {
				const wf = ledger.workflows[wfId];
				if (!wf) return;
				wf.status = "cancelled";
				markDirty();
			});
		}
		return rec;
	};
	const closed: string[] = [];
	const warnings: string[] = [];
	const host = {
		paths,
		assignedTasks,
		pending: new Map(),
		reload: () => loadTeam(paths),
		reloadAssignedTasks: () => {},
		worktreeOf: () => undefined,
		onWarning: (message: string) => warnings.push(message),
	} as unknown as RuntimeHost;
	const hooks = {
		finishTask: async (_actor: string, taskId: string) => {
			closed.push(taskId);
			return { ok: true, message: "closed" };
		},
		acceptanceRunner: { cancel: () => {} },
		onChange: () => {},
	} as unknown as WorkflowEngineHooks;

	const result = await handleWorkflowActionForHost(host, hooks, "boss", {
		action: "add",
		workflowId: wfId,
		nodes: { gate: { owner: true } },
		edges: [`${sourceId} -> gate`],
	});
	expect(raced).toBe(true);
	expect(result.ok).toBe(false);
	expect(result.message).toContain("no longer active");
	expect(closed).toEqual([]);
	expect(source.state).toBe("pending_review");
	expect(warnings).toEqual([]);
});

it("dispatch failure racing a workflow cancellation does not block-overwrite or notify", async () => {
	const dir = initGitRepo("steward-wf2-stale-dispatch-cancel-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const announced: string[] = [];
	const host = {
		paths,
		cwd: dir,
		assignedTasks: new Map(),
		pending: new Map(),
		team,
		stoppingMembers: new Set(),
		codenameOf: (name: string) => team.members[name]?.codename ?? name,
		reload: () => team,
		reloadAssignedTasks: () => {},
		worktreeOf: () => undefined,
		onWarning: () => {},
	} as unknown as RuntimeHost;
	const hooks = {
		acceptanceRunner: { cancel: () => {} },
		dispatchWorkflowTask: async (opts: { workflowId: string; workflowNodeId: string }) => {
			// Simulate the owner cancelling the workflow while dispatch is still in flight.
			mutateWorkflowLedger(paths, (ledger, markDirty) => {
				const wf = ledger.workflows[opts.workflowId];
				const node = wf?.nodes[opts.workflowNodeId];
				if (!wf || !node) return;
				wf.status = "cancelled";
				node.state = "cancelled";
				node.updatedAt = Date.now();
				markDirty();
			});
			throw new Error("simulated dispatch failure after cancellation");
		},
		announceToBoss: (text: string) => {
			announced.push(text);
			return true;
		},
		deliverReceipt: () => ({ delivered: true }),
		onChange: () => {},
	} as unknown as WorkflowEngineHooks;

	const created = await handleWorkflowActionForHost(host, hooks, "boss", {
		action: "create",
		nodes: { step: { target: "w1", goal: "Do step" } },
	});
	expect(created.ok).toBe(true);
	expect(created.message).not.toContain("Blocked:");
	expect(announced).toEqual([]);
	const wf = readWorkflowLedger(paths).workflows[created.workflowId!]!;
	expect(wf.status).toBe("cancelled");
	expect(wf.nodes.step?.state).toBe("cancelled");
	expect(wf.nodes.step?.blockReason).toBeUndefined();
	expect(wf.nodes.step?.taskId).toBeDefined();
});

it("failed automatic rework racing a terminal node transition leaves the node untouched and silent", async () => {
	const dir = initGitRepo("steward-wf2-stale-rework-terminal-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const now = Date.now();
	const compiled = compileWorkflowGraph(
		{
			nodes: {
				fix: { target: "w1", goal: "Fix it" },
				review: { target: "r1", goal: "Review it" },
			},
			edges: ["fix -> review", "review -> fix (fail, max=2)"],
		},
		{ now, isReadOnlyTarget: (target) => target === "r1", resolveExternalTask: () => undefined },
	);
	const wfId = "wf-stale-rework";
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = {
			version: 2,
			id: wfId,
			owner: "boss",
			ownerDepartment: "",
			status: "active",
			nodes: compiled.nodes,
			nodeOrder: compiled.nodeOrder,
			edges: compiled.edges,
			edgeStates: {},
			edgeSeq: compiled.edgeSeq,
			activitySeq: 2,
			createdAt: now,
			updatedAt: now,
		};
		const wf = ledger.workflows[wfId]!;
		const fix = wf.nodes.fix!;
		fix.state = "pending_review";
		fix.taskId = "t-fix";
		fix.assignedMember = "w1";
		fix.activations = 1;
		const review = wf.nodes.review!;
		review.state = "running";
		review.taskId = "t-review";
		review.assignedMember = "r1";
		review.activations = 1;
		markDirty();
	});

	const fakeFixTask = { taskId: "t-fix", target: "w1", state: "pending_review", reportedDone: true } as unknown as AssignedTaskRecord;
	const announced: string[] = [];
	let reworkFinished!: () => void;
	const reworkDone = new Promise<void>((resolve) => {
		reworkFinished = resolve;
	});
	let changed = false;
	const host = {
		paths,
		cwd: dir,
		assignedTasks: new Map([[fakeFixTask.taskId, fakeFixTask]]),
		pending: new Map(),
		team,
		stoppingMembers: new Set(),
		codenameOf: (name: string) => team.members[name]?.codename ?? name,
		reload: () => team,
		reloadAssignedTasks: () => {},
		worktreeOf: () => undefined,
		onWarning: () => {},
	} as unknown as RuntimeHost;
	const hooks = {
		acceptanceRunner: { cancel: () => {} },
		dispatchWorkflowTask: async () => {
			throw new Error("unexpected fresh dispatch");
		},
		reworkTask: async () => {
			// The node reaches a terminal state (e.g. owner closed it directly) while rework is awaited.
			mutateWorkflowLedger(paths, (ledger, markDirty) => {
				const node = ledger.workflows[wfId]?.nodes.fix;
				if (!node) return;
				node.state = "done";
				node.updatedAt = Date.now();
				markDirty();
			});
			reworkFinished();
			return { ok: false, message: "simulated automatic rework refusal" };
		},
		finishTask: async () => ({ ok: true, message: "closed" }),
		announceToBoss: (text: string) => {
			announced.push(text);
			return true;
		},
		deliverReceipt: () => ({ delivered: true }),
		onChange: () => {
			changed = true;
		},
	} as unknown as WorkflowEngineHooks;

	const outcome = onWorkflowTaskDeliveredForHost(host, hooks, {
		taskId: "t-review",
		workflowId: wfId,
		workflowNodeId: "review",
		sender: team.members.r1!,
		senderLabel: "r1",
		deliverableVersion: 1,
		summary: "changes required",
		body: "changes required",
		explicitVerdict: "fail",
	});
	expect(outcome.suppressDefaultReceipt).toBe(true);
	await reworkDone;
	await waitFor(() => changed);

	const wf = readWorkflowLedger(paths).workflows[wfId]!;
	expect(wf.status).toBe("active");
	expect(wf.nodes.fix?.state).toBe("done");
	expect(wf.nodes.fix?.blockReason).toBeUndefined();
	expect(announced.some((m) => m.includes("[WORKFLOW BLOCKED]"))).toBe(false);
});

it("workflow add warns explicitly when closing a consumed source task fails or throws", async () => {
	const dir = initGitRepo("steward-wf2-add-close-warn-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const wfId = "wf-add-close-warn";
	activeWorkflowFixture(paths, wfId);
	const sourceA = "t-readonly-source-a";
	const sourceB = "t-readonly-source-b";
	const assignedTasks = new Map<string, AssignedTaskRecord>([
		[sourceA, readOnlySourceTask(sourceA)],
		[sourceB, readOnlySourceTask(sourceB)],
	]);
	const warnings: string[] = [];
	const host = {
		paths,
		assignedTasks,
		pending: new Map(),
		team: loadTeam(paths),
		reload: () => loadTeam(paths),
		reloadAssignedTasks: () => {},
		worktreeOf: () => undefined,
		onWarning: (message: string) => warnings.push(message),
	} as unknown as RuntimeHost;
	const hooks = {
		finishTask: async (_actor: string, taskId: string) => {
			if (taskId === sourceA) return { ok: false, message: "simulated close refusal" };
			throw new Error("simulated close exception");
		},
		acceptanceRunner: { cancel: () => {} },
		onChange: () => {},
	} as unknown as WorkflowEngineHooks;

	const result = await handleWorkflowActionForHost(host, hooks, "boss", {
		action: "add",
		workflowId: wfId,
		nodes: { gate: { owner: true } },
		edges: [`${sourceA} -> gate`, `${sourceB} -> gate`],
	});
	expect(result.ok).toBe(true);
	expect(result.message).toContain(`Failed to close consumed source task ${sourceA}`);
	expect(result.message).toContain("simulated close refusal");
	expect(result.message).toContain(`Failed to close consumed source task ${sourceB}`);
	expect(result.message).toContain("simulated close exception");
	expect(warnings).toHaveLength(2);
	expect(assignedTasks.get(sourceA)?.state).toBe("pending_review");
	expect(assignedTasks.get(sourceB)?.state).toBe("pending_review");
});
