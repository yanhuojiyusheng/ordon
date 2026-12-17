import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { createDepartment } from "../../src/team/department.js";
import { addRecall, fireMembers, hireMembers, saveTeam } from "../../src/team/team.js";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.js";
import {
	buildCapacityFooter,
	FooterDeltaTracker,
	formatReadyQueue,
	stripCapacityFooter,
	type CapacityTaskView,
} from "../../src/workflow/capacity.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import {
	armWaitBarrierForHost,
	checkBossWaitForHost,
	type WaitBarrierHooks,
} from "../../src/workflow/delivery/wait-barriers.js";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import {
	detectDependencyCycle,
	evaluateTaskDependencies,
	normalizeTaskDependenciesStrict,
	planBatchDependencyOrder,
	type DependencyEvaluationContext,
	type TaskDependency,
} from "../../src/workflow/task-deps.js";
import { readTaskHistoryAll, appendTaskHistory } from "../../src/workflow/task-history.js";
import { recordTaskWorktreeDroppedUnmergedForHost, type DependencyReconcileHooks } from "../../src/workflow/tasks/dependencies.js";
import { readTaskLedger, type TaskStoreMutation } from "../../src/workflow/task-store.js";
import { WaitBarrierManager } from "../../src/workflow/wait-barrier.js";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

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

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test User");
	gitIn(dir, "config", "user.email", "test@example.com");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src/store.ts"), "export const version = 1;\n", "utf8");
	writeFileSync(join(dir, "src/cli.ts"), "export const cli = true;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

it("task-deps pure helpers: normalizes, detects cycles, topologically orders batch keys, and evaluates delivered/accepted/merged", () => {
	// Strict normalization deduplicates and rejects invalid condition
	const norm = normalizeTaskDependenciesStrict([
		{ taskId: " t-1 ", condition: "merged" },
		{ taskId: "t-1", condition: "merged" },
		{ taskId: "t-2", condition: "delivered" },
	]);
	expect(norm).toEqual([
		{ taskId: "t-1", condition: "merged" },
		{ taskId: "t-2", condition: "delivered" },
	]);
	expect(() => normalizeTaskDependenciesStrict([{ taskId: "t-1", condition: "invalid" }])).toThrow(/condition/);
	expect(() => normalizeTaskDependenciesStrict([{ taskId: "  ", condition: "merged" }])).toThrow(/non-empty/);

	// Cycle detection (self, 2-node, 3-node) vs valid diamond DAG
	const existing = new Map<string, { dependsOn?: TaskDependency[] }>([
		["t-b", { dependsOn: [{ taskId: "t-a", condition: "merged" }] }],
		["t-c", { dependsOn: [{ taskId: "t-b", condition: "delivered" }] }],
	]);
	expect(detectDependencyCycle("t-a", [{ taskId: "t-a", condition: "merged" }], existing)).toEqual(["t-a", "t-a"]);
	expect(detectDependencyCycle("t-a", [{ taskId: "t-c", condition: "delivered" }], existing)).toEqual([
		"t-a",
		"t-c",
		"t-b",
		"t-a",
	]);
	expect(
		detectDependencyCycle(
			"t-d",
			[
				{ taskId: "t-b", condition: "delivered" },
				{ taskId: "t-c", condition: "delivered" },
			],
			existing,
		),
	).toBeUndefined();

	// Batch topological order handles reverse-listed keys and rejects duplicate keys / cycles
	const planned = planBatchDependencyOrder([
		{ key: "review", dependsOn: [{ taskId: "cli", condition: "delivered" }] },
		{ key: "cli", dependsOn: [{ taskId: "store", condition: "merged" }] },
		{ key: "store" },
	]);
	expect(planned.order).toEqual([2, 1, 0]);
	expect(() => planBatchDependencyOrder([{ key: "a" }, { key: "a" }])).toThrow(/duplicate key/);
	expect(() =>
		planBatchDependencyOrder([
			{ key: "a", dependsOn: [{ taskId: "b", condition: "merged" }] },
			{ key: "b", dependsOn: [{ taskId: "a", condition: "merged" }] },
		]),
	).toThrow(/circular dependency/);

	// Evaluation truth table
	const ctx: DependencyEvaluationContext = {
		openTasks: new Map([
			["t-del", { taskId: "t-del", state: "pending_review", reportedDone: true }],
			["t-fail", { taskId: "t-fail", state: "pending_review", metricStatus: "failed" }],
			["t-mrg-open", { taskId: "t-mrg-open", state: "pending_review", reportedDone: true, mergedAt: 1000 }],
			["t-drop", { taskId: "t-drop", state: "pending_review", reportedDone: true, droppedUnmergedAt: 2000 }],
		]),
		historyById: new Map([
			["t-done-nowt", { taskId: "t-done-nowt", outcome: "done" }],
			["t-done-wt-live", { taskId: "t-done-wt-live", outcome: "done", worktreeBranch: "steward/t-done-wt-live" }],
			["t-done-wt-merged", { taskId: "t-done-wt-merged", outcome: "done", worktreeBranch: "steward/x", mergedAt: 3000 }],
			["t-cancel", { taskId: "t-cancel", outcome: "cancelled" }],
		]),
		hasLiveWorktree: (id) => id === "t-done-wt-live",
		now: 5000,
	};

	expect(evaluateTaskDependencies([{ taskId: "t-del", condition: "delivered" }], ctx).status).toBe("satisfied");
	expect(evaluateTaskDependencies([{ taskId: "t-del", condition: "accepted" }], ctx).status).toBe("waiting");
	expect(evaluateTaskDependencies([{ taskId: "t-del", condition: "merged" }], ctx).status).toBe("waiting");
	expect(evaluateTaskDependencies([{ taskId: "t-mrg-open", condition: "merged" }], ctx).status).toBe("satisfied");
	expect(evaluateTaskDependencies([{ taskId: "t-done-nowt", condition: "merged" }], ctx).status).toBe("satisfied");
	expect(evaluateTaskDependencies([{ taskId: "t-done-wt-live", condition: "merged" }], ctx).status).toBe("waiting");
	expect(evaluateTaskDependencies([{ taskId: "t-done-wt-merged", condition: "merged" }], ctx).status).toBe("satisfied");
	expect(evaluateTaskDependencies([{ taskId: "t-fail", condition: "delivered" }], ctx).status).toBe("blocked");
	expect(evaluateTaskDependencies([{ taskId: "t-drop", condition: "merged" }], ctx).status).toBe("blocked");
	expect(evaluateTaskDependencies([{ taskId: "t-cancel", condition: "accepted" }], ctx).status).toBe("blocked");
});

it("Boss E2E batch DAG: A -> B (merged) -> C (delivered) cuts B worktree off post-merge HEAD and auto-activates C on B deliver", async () => {
	const dir = freshGitRepo("task-deps-e2e");
	const bossPayloads: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deps-e2e",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "bai", codename: "Bai", role: "worker", department: "" },
		{ name: "le", codename: "Le", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};

	const startedMembers: string[] = [];
	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done"; text: string }>>>();
	let bSawStoreErrorOnStart = false;
	rt.pool.runTask = async (member) => {
		startedMembers.push(member);
		if (member === "le") {
			const leDir = boundDirs.get("le") ?? dir;
			const content = readFileSync(join(leDir, "src/store.ts"), "utf8");
			bSawStoreErrorOnStart = content.includes("ProfileStoreError");
		}
		const g = deferred<{ status: "done"; text: string }>();
		gates.set(member, g);
		return await g.promise;
	};

	rt.start();

	// Single batch create_task with intra-batch key aliases (even sharing writeScope `src/store.ts` between A & B)
	const createTool = createCreateTaskTool(() => rt);
	const batchRes = await createTool.execute(
		"tc-dag",
		{
			tasks: [
				{
					key: "store",
					target: "bai",
					title: "Fix profile store",
					goal: "Add ProfileStoreError to src/store.ts",
					isolate: true,
					writeScope: ["src/store.ts"],
				},
				{
					key: "cli",
					target: "le",
					title: "Handle store error",
					goal: "Use ProfileStoreError in src/cli.ts",
					isolate: true,
					writeScope: ["src/store.ts", "src/cli.ts"],
					dependsOn: [{ taskId: "store", condition: "merged" }],
				},
				{
					key: "review",
					target: "chen",
					title: "Review CLI handling",
					goal: "Independently review CLI handling of ProfileStoreError",
					readOnly: true,
					dependsOn: [{ taskId: "cli", condition: "delivered" }],
				},
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(batchRes.isError).toBeFalsy();
	const batchText = (batchRes.content[0] as { text: string }).text;
	expect(batchText).toContain("3/3 succeeded");
	// A and B are serialized via `merged`, so no false concurrent writeScope overlap warning is emitted
	expect(batchText).not.toContain("Potential write overlap");
	const [idA, idB, idC] = (batchRes.details as { taskIds: string[] }).taskIds as [string, string, string];
	expect(batchText).toContain(`waiting on: ${idA} merged`);
	expect(batchText).toContain(`waiting on: ${idB} delivered`);

	// Wait briefly so A's async prepareTaskWorkspace finishes creating A's worktree
	const waitStart = Date.now() + 5_000;
	while (Date.now() < waitStart && !gates.has("bai")) {
		await new Promise((r) => setTimeout(r, 20));
	}

	// Only A has started; B has NO worktree yet, `le` is still idle in [Capacity], and [WAITING DEPENDENCY] is shown
	expect(startedMembers).toEqual(["bai"]);
	expect(rt.worktreeOf(idA)).toBeDefined();
	expect(rt.worktreeOf(idB)).toBeUndefined();
	expect(rt.formatCapacityFooter("boss")).toContain("W 1/2 (idle: le)");
	const ready1 = rt.formatReadyQueue("boss")!;
	expect(ready1).toContain("[WAITING DEPENDENCY]");
	expect(ready1).toContain(`${idB} \u2192 ${idA} merged`);
	expect(ready1).toContain(`${idC} \u2192 ${idB} delivered`);
	expect(rt.getTaskText({ taskId: idB })).toContain(`Depends on: ${idA} merged (waiting)`);
	// Member `le` must NOT see waiting task B in its own `[MY TASKS]`
	expect(readMemberTasksFromDisk(rt.paths.root, "le", "worker")).not.toContain(idB);

	// `finish_task({ outcome: "done" })` is refused on never-started waiting task B
	const prematureDone = await rt.finishTask("boss", idB, { outcome: "done" });
	expect(prematureDone.ok).toBe(false);
	expect(prematureDone.message).toContain("waiting on dependencies");

	// `wait({ tasks: [idB] })` is refused because B waits on manual merge of A
	const waitB = rt.checkBossWait({ tasks: [idB], mode: "all" });
	expect(waitB.allowed).toBe(false);

	// Step 1: A edits src/store.ts in its worktree and delivers v1
	const aDir = boundDirs.get("bai")!;
	writeFileSync(join(aDir, "src/store.ts"), "export class ProfileStoreError extends Error {}\n", "utf8");
	const delAFields = { summary: "Added ProfileStoreError" };
	const delA = await rt.handleMemberRpc("bai", {
		kind: "deliver",
		requestId: "del-a",
		generation: 1,
		taskId: idA,
		fields: delAFields,
		body: renderDeliverableBody(delAFields),
	});
	expect(delA.ok).toBe(true);
	gates.get("bai")!.resolve({ status: "done", text: "delivered A" });
	await new Promise((r) => setTimeout(r, 50));

	// B requires `merged`, NOT `delivered`, so B is STILL waiting!
	expect(startedMembers).toEqual(["bai"]);
	expect(rt.worktreeOf(idB)).toBeUndefined();

	// Step 2: Boss accepts and merges A (`finish_task({ merge: true })`) -> B auto-activates off post-merge master HEAD!
	const finA = await rt.finishTask("boss", idA, {
		outcome: "done",
		merge: true,
		message: "feat: add ProfileStoreError",
	});
	expect(finA.ok, finA.message).toBe(true);

	const waitBStart = Date.now() + 5_000;
	while (Date.now() < waitBStart && !gates.has("le")) {
		await new Promise((r) => setTimeout(r, 20));
	}
	expect(startedMembers).toEqual(["bai", "le"]);
	expect(rt.worktreeOf(idB)).toBeDefined();
	expect(bSawStoreErrorOnStart).toBe(true);
	expect(readTaskLedger(rt.paths).get(idB)?.waitingDependency).toBeUndefined();
	expect(rt.getTaskText({ taskId: idB })).toContain(`Depends on: ${idA} merged (satisfied)`);

	// Now that B is actively running, `wait({ tasks: [idC], mode: "all" })` IS allowed because C depends on B `delivered`!
	expect(rt.checkBossWait({ tasks: [idC], mode: "all" })).toEqual({ allowed: true });

	// Step 3: B edits src/cli.ts and delivers v1 -> C auto-activates immediately on `delivered`!
	const bDir = boundDirs.get("le")!;
	writeFileSync(join(bDir, "src/cli.ts"), 'import { ProfileStoreError } from "./store.js";\nexport const err = ProfileStoreError;\n', "utf8");
	const delBFields = { summary: "Handled ProfileStoreError in CLI" };
	const delB = await rt.handleMemberRpc("le", {
		kind: "deliver",
		requestId: "del-b",
		generation: 1,
		taskId: idB,
		fields: delBFields,
		body: renderDeliverableBody(delBFields),
	});
	expect(delB.ok).toBe(true);
	gates.get("le")!.resolve({ status: "done", text: "delivered B" });

	const waitCStart = Date.now() + 5_000;
	while (Date.now() < waitCStart && !gates.has("chen")) {
		await new Promise((r) => setTimeout(r, 20));
	}
	expect(startedMembers).toEqual(["bai", "le", "chen"]);
	expect(readTaskLedger(rt.paths).get(idC)?.waitingDependency).toBeUndefined();
	gates.get("chen")!.resolve({ status: "done", text: "reviewed C" });
	await rt.settlePending(5_000);
});

it("dependency failure, cancel cascade, rework re-evaluation, and unmerged worktree drop handling", async () => {
	const dir = freshGitRepo("task-deps-blocks");
	const bossPayloads: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deps-blocks",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "w3", codename: "W3", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	let failNextW1 = true;
	const holdGates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string; error?: string }>>>();
	rt.pool.runTask = async (member) => {
		if (member === "w1" && failNextW1) {
			failNextW1 = false;
			return { status: "failed", text: "", error: "build crashed" };
		}
		const g = deferred<{ status: "done" | "failed"; text: string; error?: string }>();
		holdGates.set(member, g);
		return await g.promise;
	};
	rt.start();

	// 1) Upstream w1 fails -> waiting downstream w2 is marked BLOCKED in [READY] and Boss is notified
	const upA = await rt.createTask("w1", "Upstream task A");
	const downB = await rt.createTask("w2", "Downstream task B", undefined, undefined, {
		dependsOn: [{ taskId: upA.taskId, condition: "accepted" }],
	});
	expect(downB.waitingDependency).toBe(true);
	await rt.settlePending(5_000);

	const bAfterFail = readTaskLedger(rt.paths).get(downB.taskId)!;
	expect(bAfterFail.waitingDependency).toBe(true);
	expect(bAfterFail.dependencyBlock?.reason).toContain(`upstream ${upA.taskId} failed`);
	expect(rt.formatReadyQueue("boss")).toContain("dependency blocked:");
	expect(bossPayloads.some((p) => p.includes(downB.taskId) && p.includes("is blocked"))).toBe(true);

	// 2) Reworking failed upstream A clears stale dependencyBlock on waiting B back to waiting!
	const rwA = await rt.reworkTask("boss", upA.taskId, "Fix the build crash");
	expect(rwA.ok, rwA.message).toBe(true);
	const bAfterRework = readTaskLedger(rt.paths).get(downB.taskId)!;
	expect(bAfterRework.waitingDependency).toBe(true);
	expect(bAfterRework.dependencyBlock).toBeUndefined();

	// 3) Cancelling upstream A blocks B and transitively blocks C -> B
	const downC = await rt.createTask("w3", "Transitive C", undefined, undefined, {
		dependsOn: [{ taskId: downB.taskId, condition: "accepted" }],
	});
	expect(downC.waitingDependency).toBe(true);
	holdGates.get("w1")?.resolve({ status: "done", text: "stopped" });
	const cancelA = await rt.finishTask("boss", upA.taskId, { outcome: "cancelled" });
	expect(cancelA.ok, cancelA.message).toBe(true);
	expect(readTaskLedger(rt.paths).get(downB.taskId)?.dependencyBlock?.reason).toContain("cancelled");
	expect(readTaskLedger(rt.paths).get(downC.taskId)?.dependencyBlock?.reason).toContain(downB.taskId);

	// Clean up cancelled/blocked tasks
	await rt.finishTask("boss", downC.taskId, { outcome: "cancelled" });
	await rt.finishTask("boss", downB.taskId, { outcome: "cancelled" });

	// 4) Already-activated downstream on `delivered`: reworking upstream warns Boss without killing downstream
	const upD = await rt.createTask("w1", "Upstream D", undefined, undefined, { isolate: true });
	const downE = await rt.createTask("w2", "Downstream E", undefined, undefined, {
		readOnly: true,
		dependsOn: [{ taskId: upD.taskId, condition: "delivered" }],
	});
	const waitD = Date.now() + 5_000;
	while (Date.now() < waitD && !holdGates.has("w1")) await new Promise((r) => setTimeout(r, 15));
	const dDir = boundDirs.get("w1")!;
	writeFileSync(join(dDir, "src/store.ts"), "export const version = 2;\n", "utf8");
	await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-d",
		generation: 1,
		taskId: upD.taskId,
		fields: { summary: "v1 ready" },
		body: renderDeliverableBody({ summary: "v1 ready" }),
	});
	holdGates.get("w1")!.resolve({ status: "done", text: "delivered D" });
	const waitE = Date.now() + 5_000;
	while (Date.now() < waitE && !holdGates.has("w2")) await new Promise((r) => setTimeout(r, 15));
	expect(readTaskLedger(rt.paths).get(downE.taskId)?.waitingDependency).toBeUndefined();

	const rwD = await rt.reworkTask("boss", upD.taskId, "Adjust v1 output");
	expect(rwD.ok, rwD.message).toBe(true);
	expect(rwD.message).toContain("[dependencies]");
	expect(rwD.message).toContain(downE.taskId);
	// E remains alive and intact
	expect(readTaskLedger(rt.paths).get(downE.taskId)).toBeDefined();

	// 5) Unmerged worktree drop blocks a downstream waiting on `merged`
	const downF = await rt.createTask("w3", "Downstream F waiting merge", undefined, undefined, {
		dependsOn: [{ taskId: upD.taskId, condition: "merged" }],
	});
	expect(downF.waitingDependency).toBe(true);
	holdGates.get("w1")?.resolve({ status: "done", text: "done" });
	holdGates.get("w2")?.resolve({ status: "done", text: "done" });
	await rt.finishTask("boss", downE.taskId, { outcome: "cancelled" });
	await rt.finishTask("boss", upD.taskId, { outcome: "done" });
	expect(existsSync(rt.worktreeOf(upD.taskId)!.path)).toBe(true);
	const dropRes = await rt.settleWorktree(upD.taskId, "drop", { force: true });
	expect(dropRes.ok, dropRes.message).toBe(true);
	expect(readTaskLedger(rt.paths).get(downF.taskId)?.dependencyBlock?.reason).toContain("dropped without merging");
});

it("rework clears stale mergedAt so a new downstream on merged stays waiting until the reworked round merges", async () => {
	const dir = freshGitRepo("task-deps-rework-merged");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deps-rework-merged",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	rt.pool.runTask = async (member) => {
		const memberDir = boundDirs.get(member) ?? dir;
		writeFileSync(join(memberDir, "src/store.ts"), "export const version = 2;\n", "utf8");
		return { status: "done", text: "done" };
	};
	rt.start();

	const upstream = await rt.createTask("w1", "Merged upstream", undefined, undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-merged-upstream",
		generation: 1,
		taskId: upstream.taskId,
		fields: { summary: "v1 ready" },
		body: renderDeliverableBody({ summary: "v1 ready" }),
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const merged = rt.mergeWorktree(upstream.taskId);
	expect(merged.ok, merged.message).toBe(true);
	const mergedRow = readTaskLedger(rt.paths).get(upstream.taskId);
	expect(mergedRow?.state).toBe("pending_review");
	expect(mergedRow?.mergedAt).toBeTypeOf("number");

	const reworked = await rt.reworkTask("boss", upstream.taskId, "Rework after the earlier merge");
	expect(reworked.ok, reworked.message).toBe(true);
	const reworkedRow = readTaskLedger(rt.paths).get(upstream.taskId);
	expect(reworkedRow?.mergedAt, "rework must clear the previous round's mergedAt").toBeUndefined();
	expect(reworkedRow?.droppedUnmergedAt).toBeUndefined();

	const downstream = await rt.createTask("w2", "Dependent waiting for reworked merge", undefined, undefined, {
		dependsOn: [{ taskId: upstream.taskId, condition: "merged" }],
	});
	expect(downstream.waitingDependency, "downstream must wait for the reworked round to merge").toBe(true);
	const downstreamRow = readTaskLedger(rt.paths).get(downstream.taskId);
	expect(downstreamRow?.waitingDependency).toBe(true);
	expect(rt.worktreeOf(downstream.taskId)).toBeUndefined();
});

it("post-merge settlement conflict keeps mergedAt so a retry close still satisfies downstream `merged` dependencies", async () => {
	const dir = freshGitRepo("task-deps-merge-retry");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deps-merge-retry",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const startedMembers: string[] = [];
	rt.pool.runTask = async (member) => {
		startedMembers.push(member);
		if (member === "w1") {
			writeFileSync(join(boundDirs.get("w1") ?? dir, "src/store.ts"), "export const version = 2;\n", "utf8");
		}
		return { status: "done", text: "done" };
	};
	rt.start();

	const upstream = await rt.createTask("w1", "Merged upstream change", undefined, undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-merge-retry-upstream",
		generation: 1,
		taskId: upstream.taskId,
		fields: { summary: "v1 ready" },
		body: renderDeliverableBody({ summary: "v1 ready" }),
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const downstream = await rt.createTask("w2", "Dependent on merged upstream", undefined, undefined, {
		dependsOn: [{ taskId: upstream.taskId, condition: "merged" }],
	});
	expect(downstream.waitingDependency).toBe(true);

	// Inject the reported race: the merge lands, then another front-end appends a report in the settlement window,
	// so the stage-2 fingerprint recheck rejects this close with `[merge already applied]`.
	const originalSettleWorktree = rt.settleWorktree.bind(rt);
	let injectedConflict = false;
	(rt as unknown as { settleWorktree: typeof rt.settleWorktree }).settleWorktree = async (taskId, action, options) => {
		const res = await originalSettleWorktree(taskId, action, options);
		if (!injectedConflict && res.ok && action === "merge" && taskId === upstream.taskId) {
			injectedConflict = true;
			const controller = rt as unknown as {
				tasks: {
					mutateAssignedTasks: (
						fn: (tasks: Map<string, { lastReportText?: string }>, markDirty: () => void) => void,
					) => void;
				};
			};
			controller.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const row = tasks.get(upstream.taskId);
				if (!row) return;
				row.lastReportText = `${row.lastReportText ?? ""}\nconcurrent report`;
				markDirty();
			});
		}
		return res;
	};

	const failed = await rt.finishTask("boss", upstream.taskId, { outcome: "done", merge: true });
	expect(failed.ok).toBe(false);
	expect(failed.message).toContain("Settlement re-check conflict");
	expect(failed.message).toContain("[merge already applied]");
	expect(
		readTaskLedger(rt.paths).get(upstream.taskId)?.mergedAt,
		"the landed merge must be recorded on the still-open task row before the retry",
	).toBeTypeOf("number");

	// Downstream `merged` dependency must be released by the persisted stamp, not blocked as an unmerged close.
	const waitW2 = Date.now() + 5_000;
	while (Date.now() < waitW2 && !startedMembers.includes("w2")) await new Promise((r) => setTimeout(r, 15));
	expect(startedMembers).toContain("w2");
	const downRow = readTaskLedger(rt.paths).get(downstream.taskId)!;
	expect(downRow.waitingDependency).toBeUndefined();
	expect(downRow.dependencyBlock).toBeUndefined();

	const retried = await rt.finishTask("boss", upstream.taskId, { outcome: "done" });
	expect(retried.ok, retried.message).toBe(true);
	const history = readTaskHistoryAll(rt.paths).find((h) => h.taskId === upstream.taskId);
	expect(history?.mergedAt, "a retry close without merge:true must still archive the landed merge").toBeTypeOf("number");
	expect(readTaskLedger(rt.paths).get(downstream.taskId)?.dependencyBlock).toBeUndefined();
});

it("Manager member_rpc batch dependsOn + disk get_task visibility + delta [WAITING DEPENDENCY] stripping", async () => {
	const dir = freshGitRepo("task-deps-mgr");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deps-mgr",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [{ name: "lead", codename: "Lead", role: "manager", department: "" }]);
	createDepartment(rt.team, rt.paths, { name: "eng", manager: "lead" });
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "eng" },
		{ name: "w2", codename: "W2", role: "worker", department: "eng" },
	]);
	saveTeam(rt.paths, rt.team);

	const started: string[] = [];
	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done"; text: string }>>>();
	rt.pool.runTask = async (member) => {
		started.push(member);
		const g = deferred<{ status: "done"; text: string }>();
		gates.set(member, g);
		return await g.promise;
	};
	rt.start();

	const rpcRes = await rt.handleMemberRpc("lead", {
		kind: "delegate",
		requestId: "req-dag-1",
		generation: 1,
		target: "",
		task: "",
		tasks: [
			{ key: "step1", target: "w1", task: "Step 1", goal: "Step 1", readOnly: true },
			{
				key: "step2",
				target: "w2",
				task: "Step 2",
				goal: "Step 2",
				readOnly: true,
				dependsOn: [{ taskId: "step1", condition: "accepted" }],
			},
		],
	});
	expect(rpcRes.ok, rpcRes.text).toBe(true);
	const [t1, t2] = (rpcRes.details as { taskIds: string[] }).taskIds as [string, string];

	// Disk get_task for manager shows [WAITING DEPENDENCY]; disk get_task for w2 hides t2
	const mgrReady = readMemberTasksFromDisk(rt.paths.root, "lead", "manager", undefined, 1, "ready");
	expect(mgrReady).toContain("[WAITING DEPENDENCY]");
	expect(mgrReady).toContain(`${t2} -> ${t1} accepted`);
	expect(readMemberTasksFromDisk(rt.paths.root, "w2", "worker")).not.toContain(t2);

	const wait1 = Date.now() + 5_000;
	while (Date.now() < wait1 && !gates.has("w1")) await new Promise((r) => setTimeout(r, 15));
	gates.get("w1")!.resolve({ status: "done", text: "done 1" });
	await rt.settlePending(5_000);
	expect(started).toEqual(["w1"]);

	// Manager settles t1 -> t2 auto-activates
	const fin1 = await rt.finishTask("lead", t1, { outcome: "done" });
	expect(fin1.ok, fin1.message).toBe(true);
	const wait2 = Date.now() + 5_000;
	while (Date.now() < wait2 && !gates.has("w2")) await new Promise((r) => setTimeout(r, 15));
	expect(started).toEqual(["w1", "w2"]);
	gates.get("w2")!.resolve({ status: "done", text: "done 2" });
	await rt.settlePending(5_000);

	// FooterDeltaTracker omits unchanged [WAITING DEPENDENCY] and stripCapacityFooter removes it cleanly
	const delta = new FooterDeltaTracker();
	const now = 10_000_000;
	const waitingTasks: CapacityTaskView[] = [
		{
			taskId: "t-up",
			target: "w1",
			assigner: "lead",
			assignerDepartment: "eng",
			state: "active",
			createdAt: now - 5_000,
		},
		{
			taskId: "t-down",
			target: "w2",
			assigner: "lead",
			assignerDepartment: "eng",
			state: "queued",
			waitingDependency: true,
			dependsOn: [{ taskId: "t-up", condition: "merged" }],
			createdAt: now - 4_000,
		},
	];
	const f1 = buildCapacityFooter({ owner: "lead", team: rt.team, tasks: waitingTasks, now, deltaTracker: delta });
	expect(f1).toContain("[WAITING DEPENDENCY]\n  t-down \u2192 t-up merged");
	expect(stripCapacityFooter(`Receipt body${f1}`)).toBe("Receipt body");
	const f2 = buildCapacityFooter({ owner: "lead", team: rt.team, tasks: waitingTasks, now: now + 5_000, deltaTracker: delta });
	expect(f2).toBe("");
	const standaloneReady = formatReadyQueue({ owner: "lead", team: rt.team, tasks: waitingTasks, now });
	expect(standaloneReady).toContain("[WAITING DEPENDENCY]\n  t-down \u2192 t-up merged");
});

it("worktree drop stamp falls back to the history patch when the ledger mutate is not applied", () => {
	const dir = mkdtempSync(join(tmpdir(), "task-deps-drop-stamp-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	const taskId = "t-drop-busy";
	const at = 1_700_000_000_000;
	// The task already has an archived history row (e.g. an earlier closed round) while its ledger row is still open.
	appendTaskHistory(paths, {
		version: 1,
		taskId,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "W1",
		targetRole: "worker",
		department: "",
		text: "Upstream round whose worktree was dropped",
		outcome: "done",
		createdAt: 1,
		finishedAt: at - 1_000,
		durationMs: 1,
		closedBy: "boss",
		closedByLabel: "boss",
		reportPath: join(dir, "report.md"),
	});
	const openRow: AssignedTaskRecord = {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "Reopened upstream round",
		state: "active",
		reportPath: join(dir, "report.md"),
		createdAt: 1,
	};
	const openTasks = new Map<string, AssignedTaskRecord>([[taskId, openRow]]);
	let callbackRuns = 0;
	const failNewPending = (): never => {
		throw new Error("newPendingTask must not be called while stamping a drop");
	};
	const hooks: DependencyReconcileHooks = {
		reloadAssignedTasks: () => {},
		// Mirrors TaskStore's non-strict write failure (task-store.ts commitOnce): the callback runs once against a
		// copy of the ledger, memory is never synced and `{applied:false, reason:"write"}` comes back, so the
		// callback's in-memory stamp is discarded while `stampedOpen` must not suppress the history fallback.
		mutateAssignedTasks: <T>(mutator: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T): TaskStoreMutation<T> => {
			callbackRuns += 1;
			const copy = new Map<string, AssignedTaskRecord>();
			for (const [id, row] of openTasks) copy.set(id, { ...row });
			mutator(copy, () => {});
			return { applied: false, reason: "write" };
		},
		newPendingTask: failNewPending,
		queueTask: async () => {},
	};
	const host = {
		closing: false,
		stopped: false,
		isPaused: false,
		paths,
		assignedTasks: openTasks,
		taskStore: { readFault: undefined },
		reload: () => {},
	} as unknown as RuntimeHost;

	recordTaskWorktreeDroppedUnmergedForHost(host, hooks, taskId, at);

	expect(callbackRuns, "the ledger mutate callback must run exactly once").toBe(1);
	expect(openTasks.get(taskId)?.droppedUnmergedAt, "an unapplied mutate must not leave a stale in-memory stamp").toBeUndefined();
	const historyRow = readTaskHistoryAll(paths).find((h) => h.taskId === taskId);
	expect(
		historyRow?.droppedUnmergedAt,
		"an unapplied mutate must still durably stamp droppedUnmergedAt through the history fallback",
	).toBe(Math.floor(at));
});

it("fired target member missing -> dependent blocked -> re-hire -> dependent auto-unblocks and dispatches", async () => {
	const dir = freshGitRepo("task-deps-rehire");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deps-rehire",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const started: string[] = [];
	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done"; text: string }>>>();
	rt.pool.runTask = async (member) => {
		started.push(member);
		const g = deferred<{ status: "done"; text: string }>();
		gates.set(member, g);
		return await g.promise;
	};
	rt.start();

	const up = await rt.createTask("w1", "Upstream work");
	const down = await rt.createTask("w2", "Follow-up on upstream", undefined, undefined, {
		dependsOn: [{ taskId: up.taskId, condition: "accepted" }],
	});
	expect(down.waitingDependency).toBe(true);

	const waitW1 = Date.now() + 5_000;
	while (Date.now() < waitW1 && !gates.has("w1")) await new Promise((r) => setTimeout(r, 15));
	expect(started).toEqual(["w1"]);

	// Fire the dependent's target while the dependency is still unsatisfied. A completed `fire` clears the fired member's rows in `clearStoppedLedgerForHost`,
	// so reproduce the documented "roster applied, ledger cleanup incomplete" state (crash or strict ledger write failure after the roster commit) where the
	// member is gone from the roster while the waiting dependent row persists.
	fireMembers(rt.team, rt.paths, ["w2"]);
	saveTeam(rt.paths, rt.team);

	// Settle the upstream: dependency becomes satisfied but the target member is gone -> BLOCKED.
	gates.get("w1")!.resolve({ status: "done", text: "delivered upstream" });
	await rt.settlePending(5_000);
	const fin = await rt.finishTask("boss", up.taskId, { outcome: "done" });
	expect(fin.ok, fin.message).toBe(true);

	const blockedRow = readTaskLedger(rt.paths).get(down.taskId);
	expect(blockedRow?.waitingDependency, "dependent row must survive the fire and stay waiting").toBe(true);
	expect(blockedRow?.dependencyBlock?.reason).toContain("target member w2 is no longer active");

	// Re-hire the same name: the roster mutation must reconcile and dispatch the dependent.
	const rehired = await rt.hire([{ name: "w2", codename: "W2", role: "worker", department: "" }]);
	expect(rehired.ok, rehired.message).toBe(true);

	const waitW2 = Date.now() + 5_000;
	while (Date.now() < waitW2 && !started.includes("w2")) await new Promise((r) => setTimeout(r, 15));
	expect(started, "dependent must be dispatched to the re-hired member").toContain("w2");
	const afterRow = readTaskLedger(rt.paths).get(down.taskId)!;
	expect(afterRow.waitingDependency).toBeUndefined();
	expect(afterRow.dependencyBlock).toBeUndefined();

	gates.get("w2")!.resolve({ status: "done", text: "done follow-up" });
	await rt.settlePending(5_000);
});

it("recall of a fired target member unblocks and dispatches their waiting dependent", async () => {
	const dir = freshGitRepo("task-deps-recall");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deps-recall",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const started: string[] = [];
	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done"; text: string }>>>();
	rt.pool.runTask = async (member) => {
		started.push(member);
		const g = deferred<{ status: "done"; text: string }>();
		gates.set(member, g);
		return await g.promise;
	};
	rt.start();

	const up = await rt.createTask("w1", "Upstream work");
	const down = await rt.createTask("w2", "Follow-up on upstream", undefined, undefined, {
		dependsOn: [{ taskId: up.taskId, condition: "accepted" }],
	});
	expect(down.waitingDependency).toBe(true);
	const waitW1 = Date.now() + 5_000;
	while (Date.now() < waitW1 && !gates.has("w1")) await new Promise((r) => setTimeout(r, 15));
	expect(started).toEqual(["w1"]);

	// Same incomplete ledger cleanup window as the re-hire case, plus the recall record a real fire writes.
	const [removed] = fireMembers(rt.team, rt.paths, ["w2"]);
	if (!removed) throw new Error("expected fired member snapshot");
	addRecall(rt.team, removed, "fire");
	saveTeam(rt.paths, rt.team);

	gates.get("w1")!.resolve({ status: "done", text: "delivered upstream" });
	await rt.settlePending(5_000);
	const fin = await rt.finishTask("boss", up.taskId, { outcome: "done" });
	expect(fin.ok, fin.message).toBe(true);
	expect(readTaskLedger(rt.paths).get(down.taskId)?.dependencyBlock?.reason).toContain("target member w2 is no longer active");

	const recalled = await rt.recall("w2");
	expect(recalled.ok, recalled.message).toBe(true);
	const waitW2 = Date.now() + 5_000;
	while (Date.now() < waitW2 && !started.includes("w2")) await new Promise((r) => setTimeout(r, 15));
	expect(started, "dependent must be dispatched to the recalled member").toContain("w2");
	const afterRow = readTaskLedger(rt.paths).get(down.taskId)!;
	expect(afterRow.waitingDependency).toBeUndefined();
	expect(afterRow.dependencyBlock).toBeUndefined();

	gates.get("w2")!.resolve({ status: "done", text: "done follow-up" });
	await rt.settlePending(5_000);
});

it("auto-runnable dependent detection allows a diamond delivered DAG and still blocks real cycles", () => {
	const rec = (taskId: string, dependsOn: TaskDependency[]): AssignedTaskRecord => ({
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: taskId,
		state: "queued",
		waitingDependency: true,
		dependsOn,
		reportPath: `/tmp/${taskId}.md`,
		createdAt: 1,
	});
	// t-root is the only in-flight task. t-base waits on t-root delivered; t-left and t-right both wait on t-base delivered
	// (a legal diamond that requires revisiting t-base from the second sibling); t-join waits on both diamond branches.
	const assignedTasks = new Map<string, AssignedTaskRecord>([
		["t-root", { ...rec("t-root", []), waitingDependency: false, state: "active" }],
		["t-base", rec("t-base", [{ taskId: "t-root", condition: "delivered" }])],
		["t-left", rec("t-left", [{ taskId: "t-base", condition: "delivered" }])],
		["t-right", rec("t-right", [{ taskId: "t-base", condition: "delivered" }])],
		[
			"t-join",
			rec("t-join", [
				{ taskId: "t-left", condition: "delivered" },
				{ taskId: "t-right", condition: "delivered" },
			]),
		],
		["t-cyc-a", rec("t-cyc-a", [{ taskId: "t-cyc-b", condition: "delivered" }])],
		["t-cyc-b", rec("t-cyc-b", [{ taskId: "t-cyc-a", condition: "delivered" }])],
	]);
	const host = {
		assignedTasks,
		pending: new Map([["t-root", { taskId: "t-root", assigner: "boss" }]]),
		isPaused: false,
		reloadAssignedTasks: () => {},
		runningBgTaskIdsOf: () => [],
		tracker: { all: () => [] },
		pendingApproval: () => undefined,
		hasActiveAcceptanceForOwner: () => false,
		waitBarriers: new WaitBarrierManager(),
		team: { members: {} },
	} as unknown as RuntimeHost;
	const hooks = {} as unknown as WaitBarrierHooks;

	// The join task must be treated as auto-runnable through the shared diamond branch.
	expect(checkBossWaitForHost(host, { tasks: ["t-join"], mode: "all" })).toEqual({ allowed: true });
	expect(armWaitBarrierForHost(host, hooks, "boss", { tasks: ["t-join"], mode: "all" })).toEqual({
		armed: true,
		tracking: ["t-join"],
	});

	// A real delivered cycle still cannot self-progress.
	const cycleWait = checkBossWaitForHost(host, { tasks: ["t-cyc-a"], mode: "all" });
	expect(cycleWait.allowed).toBe(false);
	expect(cycleWait.allowed ? "" : cycleWait.reason).toContain("waiting on t-cyc-b delivered");
	expect(armWaitBarrierForHost(host, hooks, "boss", { tasks: ["t-cyc-a"], mode: "all" })).toEqual({
		armed: false,
		skipped: true,
		tracking: [],
	});
});
