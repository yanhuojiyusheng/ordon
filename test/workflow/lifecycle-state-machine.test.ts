/**
 * Cross-module lifecycle state-machine & invariant test suite.
 *
 * Part A exercises high-risk multi-subsystem composite chains end to end against real git repos,
 * real SQLite ledgers, real `BgTaskManager` processes, real `WorktreeCoordinator` isolation/merges,
 * real `pauseWork` / cold-restart / `resumeWork` cycles, and real rack-side worktree freeze guards.
 *
 * Part B runs a deterministic, seeded model-driven state machine (`runStateMachine`) that generates
 * valid cross-module operation sequences and asserts all 8 long-term system invariants after every step.
 * Override seeds with `STEWARD_SM_SEED=101` to replay any specific trace deterministically.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pauseStateFile, stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { checkWorktreeToolCall } from "../../src/rack/worktree-guard.ts";
import { departmentBy } from "../../src/team/department.ts";
import { computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.ts";
import { renderDeliverableBody } from "../../src/workflow/deliverable.ts";
import { readHandover } from "../../src/workflow/handover.ts";
import { profileKey, readMemberProfiles } from "../../src/workflow/member-profile.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistoryAll } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { findReusableVerificationPass, formatVerificationBlock } from "../../src/workflow/verification.ts";
import { readTaskVerification } from "../../src/workflow/verification-store.ts";
import { inspectWorktreeValidity, isDepartmentWorktree, isScratchWorktree } from "../../src/workflow/worktree.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";
import {
	resolveStateMachineSeeds,
	runStateMachine,
	type StateMachineAction,
	type StateMachineInvariant,
} from "../helpers/state-machine.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-sm-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n.pi/\n", "utf8");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src/index.ts"), "export const version = 1;\n", "utf8");
	writeFileSync(join(dir, "package.json"), '{"name":"sm-demo","version":"1.0.0"}\n', "utf8");
	gitIn(dir, "add", ".gitignore", "src/index.ts", "package.json");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

interface ControlledRuntime {
	rt: StewardRuntime;
	bossInbox: string[];
	/** Keep member turns alive in-flight until explicitly released (or resolved on deliver/abort). */
	holdTurns: boolean;
	hasStarted(member: string): boolean;
	releaseMember(member: string): void;
	releaseAll(): void;
	waitForRunTask(member: string, timeoutMs?: number): Promise<void>;
	waitForIdle(member: string, timeoutMs?: number): Promise<void>;
	restart(): Promise<void>;
}

function attachStubPool(
	rt: StewardRuntime,
	state: {
		holdTurns: boolean;
		gates: Map<string, { resolve: () => void; promise: Promise<void> }>;
		startedMembers: Set<string>;
	},
): void {
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.rebindRole = async () => true;
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async (member: string) => {
		state.startedMembers.delete(member);
		const gate = state.gates.get(member);
		if (gate) {
			state.gates.delete(member);
			gate.resolve();
		}
	};
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		if (signal?.aborted) return { status: "unknown", reason: "cancelled", text: "aborted" };
		state.startedMembers.add(member);
		if (state.holdTurns) {
			let aborted = false;
			let resolveGate!: () => void;
			const promise = new Promise<void>((resolve) => {
				resolveGate = resolve;
			});
			const entry = { resolve: resolveGate, promise };
			const onAbort = () => {
				aborted = true;
				state.startedMembers.delete(member);
				if (state.gates.get(member) === entry) state.gates.delete(member);
				resolveGate();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			state.gates.set(member, entry);
			await promise;
			signal?.removeEventListener("abort", onAbort);
			if (aborted) return { status: "unknown", reason: "cancelled", text: "aborted" };
		}
		return { status: "done", text: `${member} turn settled` };
	};
}

function createControlledRuntime(
	dir: string,
	options: { sessionId?: string; holdTurns?: boolean } = {},
): ControlledRuntime {
	const bossInbox: string[] = [];
	const sessionId = options.sessionId ?? `sess-sm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	const poolState = {
		holdTurns: options.holdTurns ?? false,
		gates: new Map<string, { resolve: () => void; promise: Promise<void> }>(),
		startedMembers: new Set<string>(),
	};

	const boot = (): StewardRuntime => {
		poolState.gates.clear();
		poolState.startedMembers.clear();
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId,
			idleCoalesceMs: 0,
			requestHireApproval: async () => true,
			deliverToBoss: (text) => {
				bossInbox.push(text);
				return true;
			},
			onChange: () => {},
		});
		trackRuntime(rt);
		attachStubPool(rt, poolState);
		rt.start();
		return rt;
	};

	const ctrl: ControlledRuntime = {
		rt: boot(),
		bossInbox,
		get holdTurns() {
			return poolState.holdTurns;
		},
		set holdTurns(v: boolean) {
			poolState.holdTurns = v;
		},
		hasStarted(member: string) {
			return poolState.startedMembers.has(member);
		},
		releaseMember(member: string) {
			poolState.startedMembers.delete(member);
			const gate = poolState.gates.get(member);
			if (gate) {
				poolState.gates.delete(member);
				gate.resolve();
			}
		},
		releaseAll() {
			poolState.startedMembers.clear();
			for (const [, gate] of poolState.gates) gate.resolve();
			poolState.gates.clear();
		},
		async waitForRunTask(member: string, timeoutMs = 3_000) {
			const deadline = Date.now() + timeoutMs;
			while (!poolState.startedMembers.has(member)) {
				if (Date.now() > deadline) throw new Error(`waitForRunTask(${member}) timed out`);
				await new Promise((r) => setTimeout(r, 10));
			}
		},
		async waitForIdle(member: string, timeoutMs = 3_000) {
			const deadline = Date.now() + timeoutMs;
			while (ctrl.rt.tracker.get(member)?.state === "running" || poolState.gates.has(member)) {
				if (Date.now() > deadline) throw new Error(`waitForIdle(${member}) timed out`);
				await new Promise((r) => setTimeout(r, 10));
			}
		},
		async restart() {
			ctrl.releaseAll();
			await ctrl.rt.stopAndWait();
			ctrl.rt = boot();
		},
	};
	return ctrl;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`waitFor(${label}) timed out`);
		await new Promise((r) => setTimeout(r, 15));
	}
}

let rpcSeq = 0;
function nextReqId(prefix = "rpc"): string {
	rpcSeq += 1;
	return `${prefix}-${rpcSeq}`;
}

async function deliverTaskViaRpc(
	rt: StewardRuntime,
	memberName: string,
	taskId: string,
	summary: string,
	options: { reworkResponse?: string; expectedVersion?: number; verification?: string } = {},
) {
	const member = rt.reload().members[memberName];
	if (!member) throw new Error(`unknown member for deliver: ${memberName}`);
	const fields = {
		summary,
		changes: `Updated files for ${taskId}`,
		verification: options.verification ?? "pnpm typecheck: PASS",
		risks: "None",
		...(options.reworkResponse ? { reworkResponse: options.reworkResponse } : {}),
	};
	return rt.handleMemberRpc(memberName, {
		kind: "deliver",
		requestId: nextReqId("del"),
		generation: member.generation ?? 1,
		taskId,
		...(options.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
		fields,
		body: renderDeliverableBody(fields),
	});
}

async function writePlanViaRpc(
	rt: StewardRuntime,
	memberName: string,
	taskId: string,
	steps: Array<{ title: string; status: "pending" | "in_progress" | "done" }>,
) {
	const member = rt.reload().members[memberName];
	if (!member) throw new Error(`unknown member for plan: ${memberName}`);
	return rt.handleMemberRpc(memberName, {
		kind: "plan",
		requestId: nextReqId("plan"),
		generation: member.generation ?? 1,
		taskId,
		steps,
		updatedAt: Date.now(),
	});
}

async function advancePlanViaRpc(rt: StewardRuntime, memberName: string, taskId: string) {
	const member = rt.reload().members[memberName];
	if (!member) throw new Error(`unknown member for advance plan: ${memberName}`);
	return rt.handleMemberRpc(memberName, {
		kind: "plan",
		requestId: nextReqId("adv"),
		generation: member.generation ?? 1,
		taskId,
		advance: true,
		updatedAt: Date.now(),
	});
}

function recordObservedVerification(
	rt: StewardRuntime,
	memberName: string,
	command: string,
	cwd: string,
	ok = true,
): void {
	const activeMember = rt.reload().members[memberName];
	if (!activeMember) throw new Error(`unknown member for verify: ${memberName}`);
	(
		rt as unknown as {
			observeMemberVerification(
				name: string,
				active: typeof activeMember,
				event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
			): void;
		}
	).observeMemberVerification(memberName, activeMember, {
		command,
		cwd,
		ok,
		durationMs: 120,
		outputTail: ok ? "PASS 1/1" : "FAIL",
	});
}

/** Check rack-side frozen worktree guard using the real disk ledger + `checkWorktreeToolCall`. */
function assertDeliveredWorktreeIsFrozen(rt: StewardRuntime, memberName: string, taskId: string): void {
	const member = rt.reload().members[memberName];
	expect(member, `member ${memberName} should exist while holding pending_review task ${taskId}`).toBeDefined();
	const wt = rt.worktreeOf(taskId);
	expect(wt && existsSync(wt.path), `worktree for pending_review task ${taskId} should exist`).toBe(true);
	const diskText = readMemberTasksFromDisk(rt.paths.root, memberName, member!.role, taskId, member!.generation ?? 1);
	expect(diskText, `disk tasks view for ${memberName}/${taskId} must reflect pending_review`).toContain("pending_review");

	const editBlocked = checkWorktreeToolCall(
		{ toolName: "edit", input: { path: "src/index.ts" } },
		wt!.path,
		{ isolated: true, repoRoot: rt.cwd, role: member!.role, deliveredFrozen: true },
	);
	expect(editBlocked?.block, `edit inside frozen worktree ${taskId} must be blocked`).toBe(true);

	const writeBlocked = checkWorktreeToolCall(
		{ toolName: "write", input: { path: "src/extra.ts", content: "x" } },
		wt!.path,
		{ isolated: true, repoRoot: rt.cwd, role: member!.role, deliveredFrozen: true },
	);
	expect(writeBlocked?.block, `write inside frozen worktree ${taskId} must be blocked`).toBe(true);

	const bashMutateBlocked = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "git commit -m 'sneak'" } },
		wt!.path,
		{ isolated: true, repoRoot: rt.cwd, role: member!.role, deliveredFrozen: true },
	);
	expect(bashMutateBlocked?.block, `mutating git bash inside frozen worktree ${taskId} must be blocked`).toBe(true);

	const bashReadAllowed = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "git status" } },
		wt!.path,
		{ isolated: true, repoRoot: rt.cwd, role: member!.role, deliveredFrozen: true },
	);
	expect(bashReadAllowed, `read-only git status inside frozen worktree ${taskId} must stay allowed`).toBeUndefined();
}

// =============================================================================
// Part A: Concrete High-Risk Cross-Module Composite Scenarios
// =============================================================================

describe("Cross-module lifecycle composite scenarios", () => {
	it("Scenario 1: temporary dept -> dispatch -> bg_task -> deliver -> pause -> cancel bg -> cold restart -> resume -> merge -> auto-dissolve", async () => {
		const dir = freshGitRepo("scen1-temp-pause-restart");
		const ctrl = createControlledRuntime(dir, { holdTurns: true });

		// 1) Permanent baseline + temporary task-force department (manager + worker).
		const baseHire = await ctrl.rt.hire([{ name: "perm_w", codename: "Ada", role: "worker" }]);
		expect(baseHire.ok).toBe(true);
		const tempHire = await ctrl.rt.hire([
			{ name: "tf_mgr", codename: "Lin", role: "manager", department: "audit-tf", temporary: true, departmentTemporary: true },
			{ name: "tf_w", codename: "Nora", role: "worker", department: "audit-tf", temporary: true, departmentTemporary: true },
		]);
		expect(tempHire.ok, tempHire.message).toBe(true);
		expect(departmentBy(ctrl.rt.reload(), "audit-tf")?.temporary).toBe(true);

		// 2) Boss dispatches mission to temporary manager; manager dispatches isolated write task to temporary worker
		//    (which lazily creates the department main-branch worktree + worker task worktree).
		const mgrTask = await ctrl.rt.createTask("tf_mgr", "Audit & patch src/audit.ts", "boss");
		await ctrl.waitForRunTask("tf_mgr");
		const workerTask = await ctrl.rt.createTask("tf_w", "Write src/audit.ts", "tf_mgr", undefined, { isolate: true });
		await ctrl.waitForRunTask("tf_w");
		const workerWt = ctrl.rt.worktreeOf(workerTask.taskId);
		expect(workerWt && existsSync(workerWt.path), "temporary worker should have an isolated worktree").toBe(true);
		const deptWt = ctrl.rt.departmentWorktreeOf("audit-tf");
		expect(deptWt && existsSync(deptWt.path), "temporary department main-branch worktree should exist").toBe(true);
		writeFileSync(join(workerWt!.path, "src/audit.ts"), "export const audited = true;\n", "utf8");

		// 3) Start a real long-running background check owned by tf_mgr.
		const bgStart = ctrl.rt.runBgTask("tf_mgr", {
			action: "start",
			command: "node -e 'setTimeout(() => console.log(\"done\"), 30000)'",
			label: "audit-check",
		});
		expect(bgStart.ok, bgStart.text).toBe(true);
		expect(ctrl.rt.bgTasks.hasRunning("tf_mgr")).toBe(true);

		// 4) Worker delivers -> manager merges worker into department branch and settles worker task, then manager delivers v1.
		const wDel = await deliverTaskViaRpc(ctrl.rt, "tf_w", workerTask.taskId, "Worker audit patch complete");
		expect(wDel.ok, wDel.text).toBe(true);
		ctrl.releaseMember("tf_w");
		await waitFor(() => ctrl.rt.assignedTasks.get(workerTask.taskId)?.state === "pending_review", 3_000, "worker pending_review");
		const wMerge = await ctrl.rt.settleWorktree(workerTask.taskId, "merge", { message: "feat: worker audit patch" });
		expect(wMerge.ok, wMerge.message).toBe(true);
		const wFinish = await ctrl.rt.finishTask("tf_mgr", workerTask.taskId, { outcome: "done" });
		expect(wFinish.ok, wFinish.message).toBe(true);

		const del = await deliverTaskViaRpc(ctrl.rt, "tf_mgr", mgrTask.taskId, "Audit patch complete on dept branch");
		expect(del.ok, del.text).toBe(true);
		ctrl.releaseMember("tf_mgr");
		await waitFor(() => ctrl.rt.assignedTasks.get(mgrTask.taskId)?.state === "pending_review", 3_000, "mgr pending_review");

		// 5) Boss settles manager's task WITHOUT merging dept worktree yet -> temp department MUST be held (unmerged dept worktree + running bg_task)!
		const settledNoMerge = await ctrl.rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(settledNoMerge.ok, settledNoMerge.message).toBe(true);
		await waitFor(() => departmentBy(ctrl.rt.reload(), "audit-tf")?.autoReleasePending === true, 3_000, "temp dept hold");
		expect(departmentBy(ctrl.rt.reload(), "audit-tf"), "temp dept must NOT vanish while unmerged worktree & running bg_task remain").toBeDefined();

		// 6) Keep a live worker task in-flight so `pauseWork` genuinely pauses active work,
		//    verify `pauseWork` cancels running bg_tasks (and also test explicit bg cancel while paused/before restart),
		//    then cold-restart while paused.
		const permTask = await ctrl.rt.createTask("perm_w", "Hold work across pause", "boss");
		await ctrl.waitForRunTask("perm_w");

		const paused = await ctrl.rt.pauseWork("mid-audit pause");
		expect(paused.ok && ctrl.rt.isPaused, paused.message).toBe(true);
		expect(existsSync(pauseStateFile(stewardPaths(dir)))).toBe(true);
		expect(ctrl.rt.bgTasks.hasRunning("tf_mgr"), "pauseWork must cancel running bg_tasks").toBe(false);
		const bgStatusAfterPause = ctrl.rt.runBgTask("tf_mgr", { action: "status", id: bgStart.task!.id });
		expect(bgStatusAfterPause.ok && bgStatusAfterPause.task?.status === "cancelled", bgStatusAfterPause.text).toBe(true);

		// 7) Cold process restart while paused -> pause state & temp dept hold & unmerged dept worktree & open task MUST survive!
		await ctrl.restart();
		expect(ctrl.rt.isPaused, "cold restart must preserve paused state").toBe(true);
		expect(departmentBy(ctrl.rt.reload(), "audit-tf"), "temp dept with unmerged worktree must survive cold restart").toBeDefined();
		expect(ctrl.rt.departmentWorktreeOf("audit-tf"), "unmerged dept worktree must survive cold restart").toBeDefined();
		expect(ctrl.rt.assignedTasks.has(permTask.taskId), "paused open task must not be lost across restart").toBe(true);
		expect(ctrl.rt.assignedTasks.has(mgrTask.taskId), "already settled task must NOT resurrect after restart").toBe(false);

		// 8) Resume, then merge the temporary department main-branch worktree into master -> temporary department must now auto-dissolve!
		ctrl.holdTurns = false;
		const resumed = await ctrl.rt.resumeWork();
		expect(resumed.ok && !ctrl.rt.isPaused, resumed.message).toBe(true);
		const mergeRes = await ctrl.rt.settleWorktree(deptWt!.taskId, "merge", { message: "feat: audit patch" });
		expect(mergeRes.ok, mergeRes.message).toBe(true);

		await waitFor(() => !departmentBy(ctrl.rt.reload(), "audit-tf"), 4_000, "temp dept auto-dissolve after merge");
		expect(ctrl.rt.reload().members.tf_mgr, "temp manager should be auto-released").toBeUndefined();
		expect(ctrl.rt.reload().members.tf_w, "temp worker should be auto-released").toBeUndefined();
		expect(existsSync(join(dir, "src/audit.ts")), "merged file must exist on master").toBe(true);
		expect(readTaskHistoryAll(ctrl.rt.paths).filter((h) => h.taskId === mgrTask.taskId)).toHaveLength(1);
		expect(ctrl.rt.formatReadyQueue("boss") ?? "").not.toContain(mgrTask.taskId);
	});

	it("Scenario 2: task -> plan -> deliver -> rework -> new plan -> duplicate identical rework preserves new plan", async () => {
		const dir = freshGitRepo("scen2-rework-plan");
		const ctrl = createControlledRuntime(dir);
		expect((await ctrl.rt.hire([{ name: "bai", codename: "Bai", role: "worker" }])).ok).toBe(true);

		const created = await ctrl.rt.createTask("bai", "Implement cache guard", "boss", undefined, { isolate: true });
		const taskId = created.taskId;

		// Round 1: write plan and deliver v1.
		const p1 = await writePlanViaRpc(ctrl.rt, "bai", taskId, [
			{ title: "Read source", status: "done" },
			{ title: "Write patch and deliver", status: "in_progress" },
		]);
		expect(p1.ok, p1.text).toBe(true);
		const del1 = await deliverTaskViaRpc(ctrl.rt, "bai", taskId, "Initial patch");
		expect(del1.ok, del1.text).toBe(true);
		// Final step auto-completed on deliver.
		expect(ctrl.rt.assignedTasks.get(taskId)?.plan?.steps.every((s) => s.status === "done")).toBe(true);

		// Rework #1: clears old round-1 plan and reopens task as active.
		const reworkText = "Handle null cache entry in edge case";
		const rw1 = await ctrl.rt.reworkTask("boss", taskId, reworkText);
		expect(rw1.ok, rw1.message).toBe(true);
		expect(ctrl.rt.assignedTasks.get(taskId)?.plan, "rework must clear stale round-1 plan").toBeUndefined();
		expect(ctrl.rt.assignedTasks.get(taskId)?.state).toBe("active");

		// Member writes a brand-new round-2 plan!
		const round2Steps = [
			{ title: "Reproduce null entry", status: "done" as const },
			{ title: "Guard null path", status: "in_progress" as const },
			{ title: "Add regression test", status: "pending" as const },
		];
		const p2 = await writePlanViaRpc(ctrl.rt, "bai", taskId, round2Steps);
		expect(p2.ok, p2.text).toBe(true);
		expect(ctrl.rt.assignedTasks.get(taskId)?.plan?.steps.map((s) => s.title)).toEqual(round2Steps.map((s) => s.title));

		// Replay the EXACT SAME rework text (e.g. model retry / duplicate command) -> MUST preserve the round-2 plan!
		const rwDup = await ctrl.rt.reworkTask("boss", taskId, reworkText);
		expect(rwDup.ok, rwDup.message).toBe(true);
		const preserved = ctrl.rt.assignedTasks.get(taskId)?.plan;
		expect(preserved, "duplicate identical rework must NEVER delete the new round-2 plan").toBeDefined();
		expect(preserved!.steps.map((s) => s.title)).toEqual(round2Steps.map((s) => s.title));
		expect(preserved!.steps.map((s) => s.status)).toEqual(["done", "in_progress", "pending"]);

		// Cold restart must also retain the exact round-2 plan.
		await ctrl.restart();
		const afterRestart = ctrl.rt.assignedTasks.get(taskId)?.plan;
		expect(afterRestart?.steps.map((s) => s.title)).toEqual(round2Steps.map((s) => s.title));
	});

	it("Scenario 3: delivered & frozen worktree stays frozen across ordinary talk and only unfreezes on rework_task", async () => {
		const dir = freshGitRepo("scen3-frozen-talk");
		const ctrl = createControlledRuntime(dir, { holdTurns: true });
		expect((await ctrl.rt.hire([{ name: "yan", codename: "Yan", role: "worker" }])).ok).toBe(true);

		const created = await ctrl.rt.createTask("yan", "Refactor helper", "boss", undefined, { isolate: true });
		const taskId = created.taskId;
		await ctrl.waitForRunTask("yan");
		const wt = ctrl.rt.worktreeOf(taskId);
		expect(wt && existsSync(wt.path)).toBe(true);
		writeFileSync(join(wt!.path, "src/helper.ts"), "export const h = 1;\n", "utf8");

		// Deliver v1 -> worktree is now frozen (pending_review).
		const del1 = await deliverTaskViaRpc(ctrl.rt, "yan", taskId, "Helper refactored");
		expect(del1.ok, del1.text).toBe(true);
		ctrl.releaseMember("yan");
		await waitFor(() => ctrl.rt.assignedTasks.get(taskId)?.state === "pending_review", 3_000, "yan pending_review");
		assertDeliveredWorktreeIsFrozen(ctrl.rt, "yan", taskId);

		// Ordinary talk (both with and without taskId) must NEVER unfreeze the worktree or change task state.
		const t1 = await ctrl.rt.sendTalk("boss", "yan", "Quick question: why did you name it h?", taskId);
		expect(t1.ok, t1.message).toBe(true);
		const t2 = await ctrl.rt.sendTalk("boss", "yan", "Also let me know if docs need updating");
		expect(t2.ok, t2.message).toBe(true);

		expect(ctrl.rt.assignedTasks.get(taskId)?.state, "talk must never flip pending_review back to active").toBe("pending_review");
		assertDeliveredWorktreeIsFrozen(ctrl.rt, "yan", taskId);

		// Member RPC scratch worktree creation must ALSO remain refused while delivered task is awaiting review.
		const scratchAttempt = await ctrl.rt.handleMemberRpc("yan", {
			kind: "worktree",
			requestId: nextReqId("wt-scratch"),
			generation: 1,
			action: "create",
			tag: "sneak",
		});
		expect(scratchAttempt.ok, "frozen member must not create scratch worktree after talk").toBe(false);
		expect(scratchAttempt.text).toMatch(/delivered|pending_review|awaiting review/i);

		// Explicit rework_task MUST unfreeze the task back to active.
		const rw = await ctrl.rt.reworkTask("boss", taskId, "Rename h to helperValue");
		expect(rw.ok, rw.message).toBe(true);
		expect(ctrl.rt.assignedTasks.get(taskId)?.state).toBe("active");
		expect(ctrl.rt.assignedTasks.get(taskId)?.reportedDone).not.toBe(true);
		const editAfterRework = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: "src/helper.ts" } },
			wt!.path,
			{ isolated: true, repoRoot: dir, role: "worker", deliveredFrozen: false },
		);
		expect(editAfterRework, "edit must be allowed once rework unfreezes the worktree").toBeUndefined();
	});

	it("Scenario 4: duplicate & concurrent finish_task(merge: true) never double-merges or double-counts history/profiles", async () => {
		const dir = freshGitRepo("scen4-dup-settle");
		const ctrl = createControlledRuntime(dir, { holdTurns: true });
		expect((await ctrl.rt.hire([{ name: "hai", codename: "Hai", role: "worker" }])).ok).toBe(true);

		const created = await ctrl.rt.createTask("hai", "Add feature X", "boss", undefined, { isolate: true });
		const taskId = created.taskId;
		await ctrl.waitForRunTask("hai");
		const wt = ctrl.rt.worktreeOf(taskId);
		writeFileSync(join(wt!.path, "src/feature-x.ts"), "export const x = 42;\n", "utf8");
		expect((await deliverTaskViaRpc(ctrl.rt, "hai", taskId, "Feature X ready")).ok).toBe(true);
		ctrl.releaseMember("hai");
		await waitFor(() => ctrl.rt.assignedTasks.get(taskId)?.state === "pending_review", 3_000, "hai pending_review");

		const commitsBefore = Number.parseInt(gitIn(dir, "rev-list", "--count", "HEAD"), 10);

		// Fire two concurrent finishTask(merge: true) calls + one sequential retry afterwards.
		const [r1, r2] = await Promise.all([
			ctrl.rt.finishTask("boss", taskId, { outcome: "done", merge: true, message: "feat: feature X" }),
			ctrl.rt.finishTask("boss", taskId, { outcome: "done", merge: true, message: "feat: feature X" }),
		]);
		const r3 = await ctrl.rt.finishTask("boss", taskId, { outcome: "done", merge: true, message: "feat: feature X" });

		// Exactly one of the concurrent calls succeeded; the duplicate retry must reject cleanly.
		expect([r1.ok, r2.ok].filter(Boolean).length, `expected exactly one concurrent finish to succeed: r1=${r1.message} r2=${r2.message}`).toBe(1);
		expect(r3.ok, `sequential duplicate finish must not re-settle: ${r3.message}`).toBe(false);

		const commitsAfter = Number.parseInt(gitIn(dir, "rev-list", "--count", "HEAD"), 10);
		expect(commitsAfter - commitsBefore, "exactly one squash/merge commit must land on master").toBe(1);
		expect(existsSync(join(dir, "src/feature-x.ts"))).toBe(true);
		expect(readTaskHistoryAll(ctrl.rt.paths).filter((h) => h.taskId === taskId)).toHaveLength(1);

		const profiles = readMemberProfiles(ctrl.rt.paths.memberProfiles);
		const haiProfile = profiles.profiles[profileKey("hai", 1)];
		expect(haiProfile?.doneCount, "profile doneCount must count the task exactly once").toBe(1);
		expect(ctrl.rt.assignedTasks.has(taskId)).toBe(false);
		expect(ctrl.rt.formatReadyQueue("boss") ?? "").not.toContain(taskId);
	});

	it("Scenario 5: verification evidence binds to exact content fingerprint & bg_task detects HEAD commit drift", async () => {
		const dir = freshGitRepo("scen5-verify-drift");
		const ctrl = createControlledRuntime(dir, { holdTurns: true });
		expect((await ctrl.rt.hire([{ name: "mu", codename: "Mu", role: "worker" }])).ok).toBe(true);

		const created = await ctrl.rt.createTask("mu", "Add parser", "boss", undefined, { isolate: true });
		const taskId = created.taskId;
		await ctrl.waitForRunTask("mu");
		const wt = ctrl.rt.worktreeOf(taskId)!;
		writeFileSync(join(wt.path, "src/parser.ts"), "export const parse = (s: string) => s.trim();\n", "utf8");

		const fp1 = computeWorktreeContentFingerprint(wt.path);
		expect(fp1).toBeTruthy();
		recordObservedVerification(ctrl.rt, "mu", "pnpm exec tsc --noEmit", wt.path, true);

		// Reusable before restart AND after cold restart on identical content fingerprint.
		expect(findReusableVerificationPass(readTaskVerification(ctrl.rt.paths, taskId).entries, "pnpm exec tsc --noEmit", fp1!)).toBeDefined();
		await ctrl.restart();
		expect(findReusableVerificationPass(readTaskVerification(ctrl.rt.paths, taskId).entries, "pnpm exec tsc --noEmit", fp1!)).toBeDefined();

		// Mutate the worktree -> fingerprint changes -> old verification MUST NOT match!
		writeFileSync(join(wt.path, "src/parser.ts"), "export const parse = (s: string) => s.toUpperCase();\n", "utf8");
		const fp2 = computeWorktreeContentFingerprint(wt.path);
		expect(fp2).toBeTruthy();
		expect(fp2).not.toBe(fp1);
		const storedAfterEdit = readTaskVerification(ctrl.rt.paths, taskId).entries;
		expect(
			findReusableVerificationPass(storedAfterEdit, "pnpm exec tsc --noEmit", fp2!),
			"verification from fp1 must NEVER be reused after content changes to fp2",
		).toBeUndefined();
		const block = formatVerificationBlock({ entries: storedAfterEdit, liveFingerprint: fp2! });
		expect(block, "verification block must flag mismatched fingerprint as STALE").toContain("STALE");

		// Background check started on commit C1 while HEAD advances to C2 must explicitly record verifiedCommit !== currentCommit.
		const headBefore = gitIn(dir, "rev-parse", "HEAD");
		const bg = ctrl.rt.runBgTask("boss", {
			action: "start",
			command: `node -e "setTimeout(() => console.log('OK'), 250)"`,
			label: "drift-check",
		});
		expect(bg.ok, bg.text).toBe(true);
		const bgId = bg.task!.id;

		// Advance master HEAD while the bg_task is still running.
		writeFileSync(join(dir, "src/unrelated.ts"), "export const u = 1;\n", "utf8");
		gitIn(dir, "add", "src/unrelated.ts");
		gitIn(dir, "commit", "-m", "advance head during bg check");
		const headAfter = gitIn(dir, "rev-parse", "HEAD");
		expect(headAfter).not.toBe(headBefore);

		await waitFor(
			() => ctrl.rt.runBgTask("boss", { action: "status", id: bgId }).task?.status === "passed",
			5_000,
			"bg drift check completion",
		);
		const statusRes = ctrl.rt.runBgTask("boss", { action: "status", id: bgId });
		expect(statusRes.ok).toBe(true);
		expect(statusRes.task?.startFullCommit).toBe(headBefore);
		expect(statusRes.task?.endFullCommit).toBe(headAfter);
		expect(statusRes.task?.aheadCommits).toBe(1);
		expect(statusRes.text, "bg_task status must warn about HEAD moving ahead of verified commit").toMatch(/additional commit|earlier commit|tainted/i);
	});

	it("Scenario 6: every actionable task stays visible to its responsible owner across hierarchy & vacant-manager handover", async () => {
		const dir = freshGitRepo("scen6-visibility");
		const ctrl = createControlledRuntime(dir);
		const hired = await ctrl.rt.hire([
			{ name: "direct_w", codename: "Ada", role: "worker" },
			{ name: "dept_m", codename: "Lin", role: "manager", department: "eng" },
			{ name: "dept_w", codename: "Omar", role: "worker", department: "eng" },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const bossTask = await ctrl.rt.createTask("direct_w", "Direct boss task", "boss");
		const deptTask = await ctrl.rt.createTask("dept_w", "Eng dept task", "dept_m");

		// Active tasks are visible in each assignee's disk view.
		expect(readMemberTasksFromDisk(ctrl.rt.paths.root, "direct_w", "worker", undefined, 1)).toContain(bossTask.taskId);
		expect(readMemberTasksFromDisk(ctrl.rt.paths.root, "dept_w", "worker", undefined, 1)).toContain(deptTask.taskId);

		// Deliver both -> bossTask appears in boss READY, deptTask appears in dept_m READY (not boss's direct noise).
		expect((await deliverTaskViaRpc(ctrl.rt, "direct_w", bossTask.taskId, "Direct done")).ok).toBe(true);
		expect((await deliverTaskViaRpc(ctrl.rt, "dept_w", deptTask.taskId, "Dept done")).ok).toBe(true);
		expect(ctrl.rt.formatReadyQueue("boss") ?? "").toContain(bossTask.taskId);
		expect(ctrl.rt.formatReadyQueue("dept_m") ?? "").toContain(deptTask.taskId);

		// Fire dept_m -> eng becomes vacant; a new delivery from dept_w must NOT vanish (lands in handover book or boss visibility).
		const deptTask2 = await ctrl.rt.createTask("dept_w", "Task during vacancy", "dept_m");
		const fired = await ctrl.rt.fire(["dept_m"], "boss");
		expect(fired.ok, fired.message).toBe(true);
		expect((await deliverTaskViaRpc(ctrl.rt, "dept_w", deptTask2.taskId, "Delivered while manager vacant")).ok).toBe(true);

		const handoverEntries = readHandover(ctrl.rt.paths, "eng");
		const visibleToBoss = (ctrl.rt.formatReadyQueue("boss") ?? "").includes(deptTask2.taskId);
		const recordedInHandover = handoverEntries.some((entry) => entry.taskId === deptTask2.taskId);
		expect(
			visibleToBoss || recordedInHandover,
			"delivery under a vacant department must be preserved in handover book or routed to acting superior",
		).toBe(true);
	});
});

// =============================================================================
// Part B: Randomized Model-Driven State-Machine Property Suite (All 8 Invariants)
// =============================================================================

interface ModelTask {
	taskId: string;
	owner: string; // "boss" or manager name
	target: string;
	department?: string;
	isolated: boolean;
	state: "active" | "pending_review" | "settled";
	outcome?: "done" | "cancelled";
	deliverableVersion: number;
	reworkCount: number;
	lastReworkText?: string;
	/** Expected plan titles for the current active round (undefined if cleared/unwritten). */
	expectedPlanTitles?: string[];
	/** Last recorded verification fingerprint & whether the worktree was edited afterwards. */
	lastVerifiedFp?: string;
	lastVerifiedCmd?: string;
	editedSinceVerify: boolean;
	merged: boolean;
}

interface ModelTempDept {
	name: string;
	manager: string;
	worker: string;
	dissolved: boolean;
}

interface StateMachineModel {
	tasks: Map<string, ModelTask>;
	settledIds: Set<string>;
	/** Expected completed ("done") task count per member (by member name). */
	completedByMember: Map<string, number>;
	tempDepts: Map<string, ModelTempDept>;
	tempMembers: Set<string>;
	paused: boolean;
	editCounter: number;
	deptCounter: number;
	tempMemberCounter: number;
}

describe("Model-driven randomized cross-module state machine", () => {
	const seeds = resolveStateMachineSeeds([101, 202, 303, 404, 505, 606, 707, 808]);
	const coverage = {
		seedsRun: 0,
		totalSteps: 0,
		actionCounts: {} as Record<string, number>,
	};

	async function runSeed(seed: number): Promise<void> {
		const actions: StateMachineAction<StateMachineModel, ControlledRuntime>[] = [
			{
				name: "create_temp_dept",
				weight: 2,
				canRun: (m) => !m.paused && m.deptCounter < 2,
				async run(m, sut) {
					m.deptCounter += 1;
					const idx = m.deptCounter;
					const deptName = `tf-${idx}`;
					const mgr = `tfm${idx}`;
					const wrk = `tfw${idx}`;
					const res = await sut.rt.hire([
						{ name: mgr, codename: `TLead${idx}`, role: "manager", department: deptName, temporary: true, departmentTemporary: true },
						{ name: wrk, codename: `TNora${idx}`, role: "worker", department: deptName, temporary: true, departmentTemporary: true },
					]);
					expect(res.ok, res.message).toBe(true);
					m.tempDepts.set(deptName, { name: deptName, manager: mgr, worker: wrk, dissolved: false });
					return deptName;
				},
			},
			{
				name: "hire_temp_member",
				weight: 1,
				canRun: (m) => !m.paused && m.tempMemberCounter < 2,
				async run(m, sut) {
					m.tempMemberCounter += 1;
					const idx = m.tempMemberCounter;
					const name = `tw${idx}`;
					const res = await sut.rt.hire([{ name, codename: `TempW${idx}`, role: "worker", temporary: true }]);
					expect(res.ok, res.message).toBe(true);
					m.tempMembers.add(name);
					return name;
				},
			},
			{
				name: "create_task",
				weight: 5,
				canRun: (m, sut) => {
					if (m.paused) return false;
					const openCount = [...m.tasks.values()].filter((t) => t.state !== "settled").length;
					if (openCount >= 4) return false;
					const roster = sut.rt.reload();
					const busy = new Set([...m.tasks.values()].filter((t) => t.state !== "settled").map((t) => t.target));
					return Object.values(roster.members).some((mem) => mem.name !== "boss" && !busy.has(mem.name));
				},
				async run(m, sut, rng) {
					const roster = sut.rt.reload();
					const busy = new Set([...m.tasks.values()].filter((t) => t.state !== "settled").map((t) => t.target));
					const candidates = Object.values(roster.members).filter((mem) => mem.name !== "boss" && !busy.has(mem.name));
					const target = rng.pick(candidates);
					const dept = target.department ? departmentBy(roster, target.department) : undefined;
					// Respect hierarchy: department workers are dispatched by their manager; direct staff & managers by boss.
					const owner = dept && dept.manager && dept.manager !== target.name ? dept.manager : "boss";
					const isolated = target.role !== "explorer" && rng.chance(0.75);
					const hasActiveMainWriter = [...m.tasks.values()].some((t) => t.state === "active" && !t.isolated);
					const created = await sut.rt.createTask(
						target.name,
						`Work item for ${target.name} #${m.tasks.size + 1}`,
						owner,
						undefined,
						isolated ? { isolate: true } : undefined,
					);
					// Wait until the turn enters `runTask` (creating its isolated worktree) unless it is a non-isolated
					// write task legitimately serialized behind an active `mainWriter`.
					if (isolated || !hasActiveMainWriter) {
						await sut.waitForRunTask(target.name, 3_000);
					}
					const actualWt = sut.rt.worktreeOf(created.taskId);
					const isIsolated = Boolean(actualWt && !isDepartmentWorktree(actualWt));
					m.tasks.set(created.taskId, {
						taskId: created.taskId,
						owner,
						target: target.name,
						...(target.department ? { department: target.department } : {}),
						isolated: isIsolated,
						state: "active",
						deliverableVersion: 0,
						reworkCount: 0,
						editedSinceVerify: false,
						merged: false,
					});
					return `${created.taskId}:${owner}->${target.name}(iso=${isIsolated})`;
				},
			},
			{
				name: "write_plan",
				weight: 4,
				canRun: (m) =>
					!m.paused && [...m.tasks.values()].some((t) => t.state === "active"),
				async run(m, sut, rng) {
					const active = [...m.tasks.values()].filter((t) => t.state === "active");
					const task = rng.pick(active);
					const roundTag = `r${task.reworkCount + 1}`;
					const titles = [`Inspect ${task.taskId} ${roundTag}`, `Implement ${roundTag}`, `Verify ${roundTag}`];
					const res = await writePlanViaRpc(sut.rt, task.target, task.taskId, [
						{ title: titles[0]!, status: "done" },
						{ title: titles[1]!, status: "in_progress" },
						{ title: titles[2]!, status: "pending" },
					]);
					expect(res.ok, res.text).toBe(true);
					task.expectedPlanTitles = titles;
					return `${task.taskId}@${roundTag}`;
				},
			},
			{
				name: "advance_plan",
				weight: 2,
				canRun: (m) =>
					!m.paused &&
					[...m.tasks.values()].some((t) => t.state === "active" && Boolean(t.expectedPlanTitles?.length)),
				async run(m, sut, rng) {
					const eligible = [...m.tasks.values()].filter((t) => t.state === "active" && Boolean(t.expectedPlanTitles?.length));
					const task = rng.pick(eligible);
					const res = await advancePlanViaRpc(sut.rt, task.target, task.taskId);
					expect(res.ok, res.text).toBe(true);
					return task.taskId;
				},
			},
			{
				name: "edit_worktree",
				weight: 4,
				canRun: (m, sut) =>
					!m.paused &&
					[...m.tasks.values()].some((t) => {
						if (t.state !== "active" || !t.isolated) return false;
						const wt = sut.rt.worktreeOf(t.taskId);
						return Boolean(wt && existsSync(wt.path));
					}),
				run(m, sut, rng) {
					const eligible = [...m.tasks.values()].filter((t) => {
						if (t.state !== "active" || !t.isolated) return false;
						const wt = sut.rt.worktreeOf(t.taskId);
						return Boolean(wt && existsSync(wt.path));
					});
					const task = rng.pick(eligible);
					const wt = sut.rt.worktreeOf(task.taskId)!;
					m.editCounter += 1;
					const fileName = `src/mod_${task.taskId.replace(/[^a-zA-Z0-9]/g, "_")}.ts`;
					writeFileSync(join(wt.path, fileName), `export const step_${m.editCounter} = ${m.editCounter};\n`, "utf8");
					if (task.lastVerifiedFp) task.editedSinceVerify = true;
					return `${task.taskId}:${fileName}#${m.editCounter}`;
				},
			},
			{
				name: "record_verification",
				weight: 3,
				canRun: (m, sut) =>
					!m.paused &&
					[...m.tasks.values()].some((t) => {
						if (t.state !== "active" || !t.isolated) return false;
						const wt = sut.rt.worktreeOf(t.taskId);
						return Boolean(wt && existsSync(wt.path));
					}),
				run(m, sut, rng) {
					const eligible = [...m.tasks.values()].filter((t) => {
						if (t.state !== "active" || !t.isolated) return false;
						const wt = sut.rt.worktreeOf(t.taskId);
						return Boolean(wt && existsSync(wt.path));
					});
					const task = rng.pick(eligible);
					const wt = sut.rt.worktreeOf(task.taskId)!;
					const cmd = "pnpm exec tsc --noEmit";
					const fp = computeWorktreeContentFingerprint(wt.path);
					expect(fp).toBeTruthy();
					recordObservedVerification(sut.rt, task.target, cmd, wt.path, true);
					task.lastVerifiedFp = fp;
					task.lastVerifiedCmd = cmd;
					task.editedSinceVerify = false;
					return `${task.taskId}@${fp!.slice(0, 8)}`;
				},
			},
			{
				name: "deliver",
				weight: 5,
				canRun: (m) =>
					!m.paused && [...m.tasks.values()].some((t) => t.state === "active"),
				async run(m, sut, rng) {
					const active = [...m.tasks.values()].filter((t) => t.state === "active");
					const task = rng.pick(active);
					const nextVer = task.deliverableVersion + 1;
					const res = await deliverTaskViaRpc(sut.rt, task.target, task.taskId, `Delivery v${nextVer} for ${task.taskId}`, {
						expectedVersion: nextVer,
						...(nextVer >= 2 || task.reworkCount > 0 ? { reworkResponse: `Addressed rework round ${task.reworkCount}` } : {}),
					});
					expect(res.ok, res.text).toBe(true);
					sut.releaseMember(task.target);
					await sut.waitForIdle(task.target);
					task.state = "pending_review";
					task.deliverableVersion = nextVer;
					return `${task.taskId}:v${nextVer}`;
				},
			},
			{
				name: "send_talk",
				weight: 4,
				canRun: (m) =>
					!m.paused && [...m.tasks.values()].some((t) => t.state === "pending_review" || t.state === "active"),
				async run(m, sut, rng) {
					const open = [...m.tasks.values()].filter((t) => t.state === "pending_review" || t.state === "active");
					const task = rng.pick(open);
					const res = await sut.rt.sendTalk(task.owner, task.target, `Status ping on ${task.taskId}`, task.taskId);
					expect(res.ok, res.message).toBe(true);
					return `${task.owner}->${task.target}(${task.taskId})`;
				},
			},
			{
				name: "rework_task",
				weight: 3,
				canRun: (m) =>
					!m.paused && [...m.tasks.values()].some((t) => t.state === "pending_review" && t.reworkCount < 2),
				async run(m, sut, rng) {
					const pending = [...m.tasks.values()].filter((t) => t.state === "pending_review" && t.reworkCount < 2);
					const task = rng.pick(pending);
					const note = `Fix round ${task.reworkCount + 1} issue on ${task.taskId}`;
					const res = await sut.rt.reworkTask(task.owner, task.taskId, note);
					expect(res.ok, res.message).toBe(true);
					task.state = "active";
					task.reworkCount += 1;
					task.lastReworkText = note;
					task.expectedPlanTitles = undefined;
					return `${task.taskId}:rw#${task.reworkCount}`;
				},
			},
			{
				name: "rework_duplicate_preserves_plan",
				weight: 3,
				canRun: (m) =>
					!m.paused &&
					[...m.tasks.values()].some(
						(t) => t.state === "active" && Boolean(t.lastReworkText) && Boolean(t.expectedPlanTitles?.length),
					),
				async run(m, sut, rng) {
					const eligible = [...m.tasks.values()].filter(
						(t) => t.state === "active" && Boolean(t.lastReworkText) && Boolean(t.expectedPlanTitles?.length),
					);
					const task = rng.pick(eligible);
					const res = await sut.rt.reworkTask(task.owner, task.taskId, task.lastReworkText!);
					expect(res.ok, res.message).toBe(true);
					// Model expects `task.expectedPlanTitles` to stay INTACT!
					return `${task.taskId}:dup-rw`;
				},
			},
			{
				name: "finish_task",
				weight: 5,
				canRun: (m) =>
					!m.paused && [...m.tasks.values()].some((t) => t.state === "pending_review"),
				async run(m, sut, rng) {
					const pending = [...m.tasks.values()].filter((t) => t.state === "pending_review");
					const task = rng.pick(pending);
					const liveOpenChildren = [...sut.rt.assignedTasks.values()].filter((r) => r.parentTaskId === task.taskId);
					const wt = sut.rt.worktreeOf(task.taskId);
					const hasValidWt = Boolean(wt && !isDepartmentWorktree(wt) && inspectWorktreeValidity(wt).valid);
					// Both boss (into master) and department managers (into dept main branch) merge valid isolated worktrees on finish.
					const shouldMerge = hasValidWt;
					const res = await sut.rt.finishTask(task.owner, task.taskId, {
						outcome: "done",
						...(shouldMerge
							? { merge: true, ...(task.owner === "boss" ? { message: `feat(${task.taskId}): accept` } : {}) }
							: {}),
					});
					if (liveOpenChildren.length > 0) {
						// Parent task with unsettled children must be refused and remain pending_review.
						expect(res.ok, `parent task ${task.taskId} with unsettled children must refuse finish_task(done)`).toBe(false);
						return `${task.taskId}:blocked-by-child`;
					}
					expect(res.ok, res.message).toBe(true);
					// If manager settled an isolated task without merging, or worktree was empty, leave valid worktrees intact
					// (to exercise temp-dept hold!) or drop empty ones naturally.
					task.state = "settled";
					task.outcome = "done";
					if (shouldMerge) task.merged = true;
					m.settledIds.add(task.taskId);
					m.completedByMember.set(task.target, (m.completedByMember.get(task.target) ?? 0) + 1);
					return `${task.taskId}(merge=${shouldMerge})`;
				},
			},
			{
				name: "finish_task_duplicate",
				weight: 2,
				canRun: (m) => !m.paused && m.settledIds.size > 0,
				async run(m, sut, rng) {
					const settled = [...m.tasks.values()].filter((t) => t.state === "settled");
					const task = rng.pick(settled);
					const res = await sut.rt.finishTask(task.owner, task.taskId, {
						outcome: "done",
						merge: task.isolated,
					});
					expect(res.ok, `duplicate finish_task(${task.taskId}) must be rejected`).toBe(false);
					return `${task.taskId}:dup-finish`;
				},
			},
			{
				name: "pause_restart_resume",
				weight: 2,
				canRun: (m) => !m.paused && [...m.tasks.values()].some((t) => t.state === "active"),
				async run(m, sut, rng) {
					const pauseRes = await sut.rt.pauseWork("sm-pause");
					// `pauseWork` returns ok with `isPaused: false` when nothing is actually running/waiting.
					if (!pauseRes.ok || !sut.rt.isPaused) return "noop-idle";
					m.paused = true;
					if (rng.chance(0.5)) {
						await sut.restart();
						expect(sut.rt.isPaused, "paused flag must survive cold restart").toBe(true);
					}
					const resumeRes = await sut.rt.resumeWork();
					expect(resumeRes.ok, resumeRes.message).toBe(true);
					m.paused = false;
					// Allow any re-enqueued isolated tasks (or the single mainWriter) to enter their stubbed `runTask` gate
					// so subsequent deliver/release stays synchronized without waiting on serialized second main writers.
					const liveIds = new Set(sut.rt.inFlightTasks().map((t) => t.taskId));
					let waitedMainWriter = false;
					for (const task of m.tasks.values()) {
						if (task.state !== "active" || !liveIds.has(task.taskId)) continue;
						if (task.isolated) {
							await sut.waitForRunTask(task.target, 2_000);
						} else if (!waitedMainWriter) {
							waitedMainWriter = true;
							await sut.waitForRunTask(task.target, 2_000);
						}
					}
					return "paused-resumed";
				},
			},
			{
				name: "cold_restart",
				weight: 3,
				canRun: (m) => !m.paused,
				async run(_m, sut) {
					await sut.restart();
					return "restarted";
				},
			},
		];

		const invariants: StateMachineInvariant<StateMachineModel, ControlledRuntime>[] = [
			{
				name: "INV-1: settled tasks never reappear in open ledger or READY queues",
				check(m, sut) {
					const diskLedger = readTaskLedger(sut.rt.paths);
					const bossReady = sut.rt.formatReadyQueue("boss") ?? "";
					const roster = sut.rt.reload();
					for (const settledId of m.settledIds) {
						expect(sut.rt.assignedTasks.has(settledId), `settled ${settledId} reappeared in assignedTasks`).toBe(false);
						expect(diskLedger.has(settledId), `settled ${settledId} reappeared in disk ledger`).toBe(false);
						expect(bossReady, `settled ${settledId} reappeared in boss READY queue`).not.toContain(settledId);
						for (const dept of roster.departments) {
							if (!dept.manager || !roster.members[dept.manager]) continue;
							expect(sut.rt.formatReadyQueue(dept.manager) ?? "", `settled ${settledId} reappeared in ${dept.manager} READY`).not.toContain(
								settledId,
							);
						}
					}
				},
			},
			{
				name: "INV-2: temporary departments with unmerged worktrees or open subordinate tasks must not vanish",
				check(m, sut) {
					const roster = sut.rt.reload();
					const allWts = sut.rt.worktreeList();
					for (const td of m.tempDepts.values()) {
						const liveDept = departmentBy(roster, td.name);
						const deptTasks = [...m.tasks.values()].filter((t) => t.department === td.name && t.state !== "settled");
						const deptMemberSet = new Set([td.manager, td.worker]);
						const validUnmergedWts = allWts.filter(
							(wt) =>
								!isScratchWorktree(wt) &&
								((wt.department === td.name) || (wt.owner !== undefined && deptMemberSet.has(wt.owner))) &&
								inspectWorktreeValidity(wt).valid,
						);
						if (deptTasks.length > 0 || validUnmergedWts.length > 0) {
							expect(
								liveDept,
								`temp dept "${td.name}" vanished while openTasks=${deptTasks.length}, validUnmergedWts=${validUnmergedWts.map((w) => w.taskId).join(",")}`,
							).toBeDefined();
						}
					}
				},
			},
			{
				name: "INV-3: delivered isolated worktrees remain frozen across talk and restarts",
				check(m, sut) {
					for (const task of m.tasks.values()) {
						if (task.state !== "pending_review" || !task.isolated) continue;
						assertDeliveredWorktreeIsFrozen(sut.rt, task.target, task.taskId);
					}
				},
			},
			{
				name: "INV-4: settled tasks are never double-archived or double-counted in member profiles",
				check(m, sut) {
					const history = readTaskHistoryAll(sut.rt.paths);
					for (const settledId of m.settledIds) {
						const matches = history.filter((h) => h.taskId === settledId);
						expect(matches.length, `task ${settledId} should appear exactly once in task-history`).toBe(1);
					}
					const profiles = readMemberProfiles(sut.rt.paths.memberProfiles);
					for (const [memberName, expectedCount] of m.completedByMember) {
						const rec = profiles.profiles[profileKey(memberName, 1)];
						expect(rec?.doneCount ?? 0, `member ${memberName} doneCount mismatch`).toBe(expectedCount);
					}
				},
			},
			{
				name: "INV-5: current-round plan survives duplicate rework and restarts",
				check(m, sut) {
					for (const task of m.tasks.values()) {
						if (task.state !== "active" || !task.expectedPlanTitles) continue;
						const live = sut.rt.assignedTasks.get(task.taskId);
						expect(live?.plan, `active task ${task.taskId} lost its current-round plan`).toBeDefined();
						expect(live!.plan!.steps.map((s) => s.title)).toEqual(task.expectedPlanTitles);
					}
				},
			},
			{
				name: "INV-6: every actionable task is visible to its responsible owner and assignee",
				check(m, sut) {
					const roster = sut.rt.reload();
					for (const task of m.tasks.values()) {
						if (task.state === "settled") continue;
						const targetMember = roster.members[task.target];
						if (targetMember) {
							const diskView = readMemberTasksFromDisk(
								sut.rt.paths.root,
								task.target,
								targetMember.role,
								task.taskId,
								targetMember.generation ?? 1,
							);
							expect(diskView, `assignee ${task.target} must see open task ${task.taskId}`).toContain(task.taskId);
						}
						if (task.state === "pending_review") {
							const ownerReady = sut.rt.formatReadyQueue(task.owner) ?? "";
							expect(ownerReady, `owner ${task.owner} must see pending_review task ${task.taskId} in READY`).toContain(
								task.taskId,
							);
						}
					}
				},
			},
			{
				name: "INV-7: stored verification evidence matches live content fingerprint iff unedited",
				check(m, sut) {
					for (const task of m.tasks.values()) {
						if (task.state === "settled" || !task.isolated || !task.lastVerifiedFp || !task.lastVerifiedCmd) continue;
						const wt = sut.rt.worktreeOf(task.taskId);
						if (!wt || !existsSync(wt.path)) continue;
						const liveFp = computeWorktreeContentFingerprint(wt.path);
						expect(liveFp).toBeTruthy();
						const entries = readTaskVerification(sut.rt.paths, task.taskId).entries;
						const match = findReusableVerificationPass(entries, task.lastVerifiedCmd, liveFp!);
						if (task.editedSinceVerify) {
							expect(match, `stale verification for ${task.taskId} must NOT match after edit`).toBeUndefined();
						} else {
							expect(match, `fresh verification for ${task.taskId} must remain reusable while unedited`).toBeDefined();
						}
					}
				},
			},
			{
				name: "INV-8: no non-settled task is lost from runtime or disk ledger",
				check(m, sut) {
					const diskLedger = readTaskLedger(sut.rt.paths);
					for (const task of m.tasks.values()) {
						if (task.state === "settled") continue;
						const memRec = sut.rt.assignedTasks.get(task.taskId);
						const diskRec = diskLedger.get(task.taskId);
						expect(memRec, `non-settled task ${task.taskId} missing from assignedTasks`).toBeDefined();
						expect(diskRec, `non-settled task ${task.taskId} missing from disk ledger`).toBeDefined();
						if (task.state === "active") {
							expect(
								memRec!.state === "active" || memRec!.state === "queued",
								`state drift on ${task.taskId}: expected active|queued, got ${memRec!.state}`,
							).toBe(true);
							expect(
								diskRec!.state === "active" || diskRec!.state === "queued",
								`disk state drift on ${task.taskId}: expected active|queued, got ${diskRec!.state}`,
							).toBe(true);
						} else {
							expect(memRec!.state, `state drift on ${task.taskId}`).toBe(task.state);
							expect(diskRec!.state, `disk state drift on ${task.taskId}`).toBe(task.state);
						}
						if (task.deliverableVersion > 0) {
							expect(diskRec!.deliverableVersion, `deliverableVersion drift on ${task.taskId}`).toBe(task.deliverableVersion);
						}
					}
				},
			},
		];

		const report = await runStateMachine<StateMachineModel, ControlledRuntime>({
			seeds: [seed],
			stepsPerSeed: 28,
			async setup(seed) {
				const dir = freshGitRepo(`fuzz-${seed}`);
				const ctrl = createControlledRuntime(dir, { sessionId: `sess-fuzz-${seed}`, holdTurns: true });
				const hired = await ctrl.rt.hire([
					{ name: "w1", codename: "Alpha", role: "worker" },
					{ name: "w2", codename: "Beta", role: "worker" },
				]);
				expect(hired.ok, hired.message).toBe(true);
				const model: StateMachineModel = {
					tasks: new Map(),
					settledIds: new Set(),
					completedByMember: new Map(),
					tempDepts: new Map(),
					tempMembers: new Set(),
					paused: false,
					editCounter: 0,
					deptCounter: 0,
					tempMemberCounter: 0,
				};
				return { model, sut: ctrl };
			},
			async teardown(_m, sut) {
				sut.releaseAll();
				await sut.rt.stopAndWait();
			},
			actions,
			invariants,
		});

		expect(report.seedsRun).toBe(1);
		expect(report.totalSteps).toBeGreaterThan(0);
		coverage.seedsRun += report.seedsRun;
		coverage.totalSteps += report.totalSteps;
		for (const [name, count] of Object.entries(report.actionCounts)) {
			coverage.actionCounts[name] = (coverage.actionCounts[name] ?? 0) + count;
		}
	}

	for (const seed of seeds) {
		it(`preserves all 8 cross-module invariants across randomized operation sequences, pauses, and cold restarts (seed ${seed})`, async () => {
			await runSeed(seed);
		}, 60_000);
	}

	afterAll(() => {
		// Only assert aggregate coverage when the full default seed set ran; filtering (-t) or
		// single-seed replay (STEWARD_SM_SEED=...) intentionally runs a subset of traces.
		if (process.env.STEWARD_SM_SEED?.trim() || coverage.seedsRun !== seeds.length) return;
		expect(coverage.seedsRun).toBe(seeds.length);
		expect(coverage.totalSteps).toBeGreaterThan(0);
		// Ensure the randomized traces actually covered the critical cross-module transitions.
		expect((coverage.actionCounts.create_task ?? 0)).toBeGreaterThan(0);
		expect((coverage.actionCounts.deliver ?? 0)).toBeGreaterThan(0);
		expect((coverage.actionCounts.send_talk ?? 0)).toBeGreaterThan(0);
		expect((coverage.actionCounts.finish_task ?? 0)).toBeGreaterThan(0);
		expect((coverage.actionCounts.cold_restart ?? 0)).toBeGreaterThan(0);
	});
});
