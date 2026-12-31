import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { checkPostDoneToolCall, shouldDeferAndSealDoneReport } from "../../src/rack/rack-protocol.js";
import { ZERO_USAGE, type MemberUsage } from "../../src/team/types.js";
import { registerBossTools } from "../../src/tools/boss/index.js";
import { createMemberTools } from "../../src/tools/member/index.js";
import { readTaskMetrics } from "../../src/workflow/metrics.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { git } from "../../src/workflow/worktree.js";
import { hireApproved } from "../helpers/team-factory.js";
import { freshRepo, internals } from "./_worktree-fixture.js";

it("execution-mode contract: stateful/mutex tools (including create_wf/update_wf/finish_wf) declare executionMode=sequential, while read/chat tools stay concurrent", () => {
	const bossTools = new Map<string, ToolDefinition>();
	const fakePi = {
		registerTool(tool: ToolDefinition) {
			bossTools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	registerBossTools(
		fakePi,
		() => {
			throw new Error("unused");
		},
		() => {},
		() => {},
	);

	const bossSequential = [
		"worktree",
		"create_wf",
		"update_wf",
		"finish_wf",
		"dept",
		"hire",
		"fire",
		"pause",
		"resume",
		"wait",
	];
	for (const name of bossSequential) {
		expect(bossTools.get(name)?.executionMode, `Boss ${name} must declare executionMode: "sequential"`).toBe("sequential");
	}
	for (const name of ["get_wf", "board", "note", "plan", "talk"]) {
		expect(bossTools.get(name)?.executionMode, `Boss ${name} keeps the default concurrent mode`).toBeUndefined();
	}

	const memberTools = createMemberTools(
		[
			"worktree",
			"create_wf",
			"update_wf",
			"finish_wf",
			"dept",
			"hire",
			"fire",
			"report",
			"wait",
			"get_wf",
			"board",
			"note",
			"plan",
			"talk",
		],
		1,
		"manager",
		"Platform",
		() => true,
		() => {},
	);
	const memberByName = new Map(memberTools.map((tool) => [tool.name, tool] as const));
	for (const name of ["worktree", "create_wf", "update_wf", "finish_wf", "dept", "hire", "fire", "report", "wait"]) {
		expect(memberByName.get(name)?.executionMode, `Member ${name} must declare executionMode: "sequential"`).toBe("sequential");
	}
	for (const name of ["get_wf", "board", "note", "plan", "talk"]) {
		expect(memberByName.get(name)?.executionMode, `Member ${name} keeps the default concurrent mode`).toBeUndefined();
	}
});

it("in-flight settleWorktree serialization and new-task start waiting: a new task does not jump the queue before the merge finishes, starts from the latest HEAD after it, and two settles do not step on each other", async () => {
	const dir = freshRepo("settle-barrier");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [
			{ name: "m1", codename: "Manny", role: "manager", department: "Platform" },
			{ name: "w1", codename: "Ace", role: "worker", department: "" },
		]);

		const events: string[] = [];
		let releaseDirGate: (() => void) | undefined;
		let releaseDirEnteredResolve: (() => void) | undefined;
		const releaseDirEntered = new Promise<void>((resolve) => {
			releaseDirEnteredResolve = resolve;
		});

		const pool = runtime.pool as unknown as {
			setContext: () => Promise<void>;
			setMemberDir: (member: string, nextDir: string | undefined) => Promise<void>;
			releaseMemberDir: (member: string, expectedDir: string) => Promise<{ confirmed: boolean }>;
			runTask: (member: string) => Promise<{ status: "done"; text: string }>;
		};
		pool.setContext = async () => {};
		pool.setMemberDir = async () => {};
		pool.releaseMemberDir = async () => {
			events.push("settle1:release-enter");
			releaseDirEnteredResolve?.();
			await new Promise<void>((resolve) => {
				releaseDirGate = resolve;
			});
			events.push("settle1:release-exit");
			return { confirmed: true };
		};
		let observedHeadWhenTaskRan = "";
		pool.runTask = async (member: string) => {
			events.push(`task:${member}:start`);
			observedHeadWhenTaskRan = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			return { status: "done", text: "ok" };
		};

		// Prepare a department main-branch worktree with a resident manager, and commit one real change in it
		const initRes = await runtime.ensureDepartmentWorktree("Platform", { owner: "m1", assigner: "boss" });
		if (!initRes.ok) throw new Error(initRes.message);
		const deptWt = initRes.record;
		const bindWarn = await runtime.bindMemberWorktree("m1", deptWt);
		expect(bindWarn).toBeUndefined();
		const beforeMergeHead = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
		writeFileSync(join(deptWt.path, "merged.txt"), "from dept branch\n");
		git(deptWt.path, ["add", "merged.txt"]);
		git(deptWt.path, ["commit", "-m", "feat: dept change"]);

		const { worktrees } = internals(runtime);

		// 1) start the first settleWorktree(merge), deliberately stuck in the releaseMemberDir async window
		const settle1Promise = runtime.settleWorktree(deptWt.taskId, "merge");
		await releaseDirEntered;
		expect(worktrees.isSettling()).toBe(true);

		// 2) while the merge is in flight, concurrently:
		//    - start a second settleWorktree (it must queue behind the first, not step on it)
		//    - dispatch a main-directory write task to w1 (it may only start after the merge completes, avoiding mainWriter conflict or a stale HEAD read)
		const settle2Promise = worktrees.settleWorktree("t-nonexistent", "drop", () => {
			events.push("settle2:run");
			return { ok: true, message: "noop" };
		});
		await runtime.createTask("w1", "new task after the merge");

		// Yield to microtasks and the event loop briefly: settle2 and w1 must not start before settle1 is released
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(events).toEqual(["settle1:release-enter"]);

		// 3) release settle1 to complete the merge
		releaseDirGate?.();
		const [res1, res2] = await Promise.all([settle1Promise, settle2Promise]);
		await runtime.settlePending(5_000);

		expect(res1.ok, res1.message).toBe(true);
		expect(res2.ok, res2.message).toBe(true);
		expect(worktrees.isSettling()).toBe(false);

		// Verify strict ordering: only after settle1 fully finishes (including git merge) do settle2 and the new task start, and the new task sees the post-merge HEAD
		const afterMergeHead = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
		expect(afterMergeHead).not.toBe(beforeMergeHead);
		expect(observedHeadWhenTaskRan).toBe(afterMergeHead);
		expect(events.indexOf("settle1:release-exit")).toBeLessThan(events.indexOf("settle2:run"));
		expect(events.indexOf("settle1:release-exit")).toBeLessThan(events.indexOf("task:w1:start"));
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("settleWorktree(merge) waits for an already-reported task's in-flight wrap-up to release the worktree lock, while still refusing unfinished tasks immediately", async () => {
	const dir = freshRepo("settle-wait-delivered-wrapup");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	let finishTurnGate: (() => void) | undefined;
	try {
		await hireApproved(runtime, [
			{ name: "w1", codename: "Yu", role: "worker", department: "" },
		]);

		let turnStartedResolve: (() => void) | undefined;
		const turnStarted = new Promise<void>((resolve) => {
			turnStartedResolve = resolve;
		});
		let boundDir = "";
		const pool = runtime.pool as unknown as {
			setContext: () => Promise<void>;
			setMemberDir: (member: string, nextDir: string | undefined) => Promise<void>;
			releaseMemberDir: (member: string, expectedDir: string) => Promise<{ confirmed: boolean }>;
			runTask: (member: string) => Promise<{ status: "done"; text: string }>;
		};
		pool.setContext = async () => {};
		pool.setMemberDir = async (_member, nextDir) => {
			boundDir = nextDir ?? "";
		};
		pool.releaseMemberDir = async () => {
			boundDir = "";
			return { confirmed: true };
		};
		pool.runTask = async () => {
			writeFileSync(join(boundDir, "deliverable.txt"), "translated\n");
			turnStartedResolve?.();
			await new Promise<void>((resolve) => {
				finishTurnGate = resolve;
			});
			return { status: "done", text: "Submitted for acceptance." };
		};

		const task = await runtime.createTask("w1", "translate hints", "boss", undefined, {
			isolate: true,
		});
		await turnStarted;

		// 1) Before report(done): merge must refuse immediately without waiting for the task turn.
		const earlyStart = Date.now();
		const earlyMerge = await runtime.settleWorktree(task.taskId, "merge", { wrapUpWaitMs: 5_000 });
		expect(earlyMerge.ok).toBe(false);
		expect(Date.now() - earlyStart).toBeLessThan(1_000);
		expect(earlyMerge.message).toMatch(/not finished yet|in use or under review/);

		// 2) Member calls report(done) while its turn is still emitting its closing sentence (runTask not yet resolved).
		const w1 = runtime.team.members.w1!;
		(runtime as unknown as { delivery: { deliverReport: (m: unknown, e: unknown) => void } }).delivery.deliverReport(w1, {
			kind: "report",
			generation: w1.generation ?? 1,
			reportKind: "done",
			taskId: task.taskId,
			escalate: false,
			text: "Conclusion: done.",
		});

		// Boss calls worktree(merge) immediately while Yu's closing sentence finishes 40ms later.
		const mergePromise = runtime.settleWorktree(task.taskId, "merge", { wrapUpWaitMs: 5_000 });
		setTimeout(() => finishTurnGate?.(), 40);
		const merged = await mergePromise;
		expect(merged.ok, `merge should wait for wrap-up and succeed in one shot: ${merged.message}`).toBe(true);
		expect(git(dir, ["show", "HEAD:deliverable.txt"]).stdout.trim()).toBe("translated");
	} finally {
		finishTurnGate?.();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack post-done seal: non-escalated sole-task report(done) defers emission and blocks trailing tool calls; multi-task and escalations stay unsealed", () => {
	expect(
		shouldDeferAndSealDoneReport({
			busy: true,
			escalate: false,
			taskId: "t-1",
			openTasks: [{ taskId: "t-1", state: "active" }],
		}),
	).toBe(true);

	// Another already-pending_review task does not prevent sealing the sole active task.
	expect(
		shouldDeferAndSealDoneReport({
			busy: true,
			escalate: false,
			taskId: "t-2",
			openTasks: [
				{ taskId: "t-1", state: "pending_review" },
				{ taskId: "t-2", state: "active" },
			],
		}),
	).toBe(true);

	// Another active task must NOT seal so the member can continue working on it.
	expect(
		shouldDeferAndSealDoneReport({
			busy: true,
			escalate: false,
			taskId: "t-1",
			openTasks: [
				{ taskId: "t-1", state: "active" },
				{ taskId: "t-2", state: "active" },
			],
		}),
	).toBe(false);

	// A queued task is activated only after this turn settles, so it must NOT prevent sealing the sole active task.
	expect(
		shouldDeferAndSealDoneReport({
			busy: true,
			escalate: false,
			taskId: "t-1",
			openTasks: [
				{ taskId: "t-1", state: "active" },
				{ taskId: "t-2", state: "queued" },
			],
		}),
	).toBe(true);

	// Escalations and idle calls must deliver immediately.
	expect(
		shouldDeferAndSealDoneReport({
			busy: true,
			escalate: true,
			taskId: "t-1",
			openTasks: [{ taskId: "t-1", state: "active" }],
		}),
	).toBe(false);
	expect(
		shouldDeferAndSealDoneReport({
			busy: false,
			escalate: false,
			taskId: "t-1",
			openTasks: [{ taskId: "t-1", state: "active" }],
		}),
	).toBe(false);

	expect(checkPostDoneToolCall(undefined, { toolName: "bash" })).toBeUndefined();
	const blocked = checkPostDoneToolCall("t-1", { toolName: "bash" });
	expect(blocked?.block).toBe(true);
	expect(blocked?.terminate).toBe(true);
	expect(blocked?.reason).toContain("t-1");
	expect(blocked?.reason).toContain("bash");

	// Pure read-only `get_wf` batched alongside `deliver` in the same assistant turn is allowed without a spurious isError.
	expect(checkPostDoneToolCall("t-1", { toolName: "get_wf" })).toBeUndefined();

	// Every follow-up mutating/side-effecting tool call after a sole-task deliver (including compress and duplicate deliver) is hard-blocked with terminate: true.
	for (const forbidden of ["bash", "edit", "write", "read", "plan", "deliver", "report", "talk", "wait", "compress", "decompress", "search_context"]) {
		const verdict = checkPostDoneToolCall("t-1", { toolName: forbidden });
		expect(verdict?.block, `${forbidden} must stay hard-blocked after deliver`).toBe(true);
		expect(verdict?.terminate, `${forbidden} block verdict must terminate the tool batch`).toBe(true);
	}
});

it("finish_task(done) refuses to close a task whose isolated worktree still holds unmerged changes, succeeds after merge, and still allows cancel", async () => {
	const dir = freshRepo("finish-blocks-unmerged-wt");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [
			{ name: "w1", codename: "Yu", role: "worker", department: "" },
			{ name: "w2", codename: "Zhou", role: "worker", department: "" },
		]);

		const boundDirs = new Map<string, string>();
		const pool = runtime.pool as unknown as {
			setContext: () => Promise<void>;
			setMemberDir: (member: string, nextDir: string | undefined) => Promise<void>;
			releaseMemberDir: (member: string) => Promise<{ confirmed: boolean }>;
			runTask: (member: string) => Promise<{ status: "done"; text: string }>;
		};
		pool.setContext = async () => {};
		pool.setMemberDir = async (member, nextDir) => {
			if (nextDir) boundDirs.set(member, nextDir);
			else boundDirs.delete(member);
		};
		pool.releaseMemberDir = async (member) => {
			boundDirs.delete(member);
			return { confirmed: true };
		};
		pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member);
			if (wtDir) writeFileSync(join(wtDir, `${member}.txt`), `change by ${member}\n`);
			return { status: "done", text: "finished edits" };
		};

		const t1 = await runtime.createTask("w1", "implement feature A", "boss", undefined, { isolate: true });
		const t2 = await runtime.createTask("w2", "implement feature B", "boss", undefined, { isolate: true });
		await runtime.settlePending(5_000);

		// 1) Attempting finish_task(done) before merging must be refused (prevents silent code loss when merge failed).
		const blocked = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "premature close" });
		expect(blocked.ok).toBe(false);
		expect(blocked.message).toContain("unsettled changes");
		expect(blocked.message).toContain('action: "merge"');
		expect(runtime.assignedTasksOf("w1").some((r) => r.taskId === t1.taskId)).toBe(true);

		// 2) Once merged, finish_task(done) succeeds and code is safely on HEAD.
		const merged = await runtime.settleWorktree(t1.taskId, "merge");
		expect(merged.ok, merged.message).toBe(true);
		const closed = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "merged and accepted" });
		expect(closed.ok, closed.message).toBe(true);
		expect(git(dir, ["show", "HEAD:w1.txt"]).stdout.trim()).toBe("change by w1");

		// 3) Cancelling (outcome: "cancelled") is still allowed even when the worktree is unmerged.
		const cancelled = await runtime.finishTask("boss", t2.taskId, { outcome: "cancelled", summary: "discarded" });
		expect(cancelled.ok, cancelled.message).toBe(true);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("finish_task(done) waits for an already-reported task's closing stop turn so final turn usage is not truncated from metrics.jsonl", async () => {
	const dir = freshRepo("finish-waits-tail-metrics");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	let finishTurnGate: (() => void) | undefined;
	try {
		await hireApproved(runtime, [
			{ name: "w1", codename: "Yu", role: "worker", department: "" },
		]);

		let usage: MemberUsage = { ...ZERO_USAGE };
		let cost = 0;
		let turnStartedResolve: (() => void) | undefined;
		const turnStarted = new Promise<void>((resolve) => {
			turnStartedResolve = resolve;
		});
		const rt = runtime as unknown as {
			usageOf: () => { usage: MemberUsage; cost: number };
			delivery: { deliverReport: (m: unknown, e: unknown) => void };
			paths: OrdonRuntime["paths"];
		};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		const pool = runtime.pool as unknown as {
			setContext: () => Promise<void>;
			say: () => Promise<void>;
			runTask: () => Promise<{ status: "done"; text: string }>;
		};
		pool.setContext = async () => {};
		pool.say = async () => {};
		pool.runTask = async () => {
			// Usage accumulated up to report(done) (T307..T311).
			usage = { input: 8_360, output: 1_522, cacheRead: 440_960, cacheWrite: 0, total: 450_842 };
			cost = 0.00349;
			turnStartedResolve?.();
			await new Promise<void>((resolve) => {
				finishTurnGate = resolve;
			});
			// Usage after T312 (report turn) + T313 (closing stop turn) land before agent_settled.
			usage = { input: 10_200, output: 1_950, cacheRead: 624_960, cacheWrite: 0, total: 637_110 };
			cost = 0.00447;
			return { status: "done", text: "Done." };
		};

		const task = await runtime.createTask("w1", "audit i18n messages", "boss", undefined, { readOnly: true });
		await turnStarted;

		const w1 = runtime.team.members.w1!;
		rt.delivery.deliverReport(w1, {
			kind: "report",
			generation: w1.generation ?? 1,
			reportKind: "done",
			taskId: task.taskId,
			escalate: false,
			text: "Conclusion: audited.",
		});

		// Boss calls finish_task(done) immediately while T312+T313 is still wrapping up 50ms later.
		const finishPromise = runtime.finishTask("boss", task.taskId, {
			outcome: "done",
			summary: "accepted",
			wrapUpWaitMs: 5_000,
		});
		setTimeout(() => finishTurnGate?.(), 50);
		const finished = await finishPromise;
		expect(finished.ok, finished.message).toBe(true);

		const rows = readTaskMetrics(rt.paths).filter((m) => m.taskId === task.taskId);
		expect(rows.length, `must write exactly 1 complete metrics row, actual ${JSON.stringify(rows)}`).toBe(1);
		expect(rows[0]!.usage.cacheRead).toBe(624_960);
		expect(rows[0]!.usage.total).toBe(637_110);
		expect(Math.abs(rows[0]!.cost - 0.00447)).toBeLessThan(1e-6);
	} finally {
		finishTurnGate?.();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
