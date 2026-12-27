
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	buildWaitBarrierEvent,
	checkMemberWait,
	memberWaitNeedsHostNotice,
	type RackEvent,
} from "../../src/rack/rack-protocol.ts";
import { saveApproval, type HireRequest } from "../../src/team/approval.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createWaitTool } from "../../src/tools/wait.ts";
import { normalizeDeliverableFields } from "../../src/workflow/deliverable.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { DEFAULT_WAIT_IDLE_TIMEOUT_MS, type WaitRequest } from "../../src/workflow/wait-barrier.ts";
import { freshTemplateRepo } from "../helpers/fixture.ts";

const cleanupDirs: string[] = [];
const activeRuntimes: StewardRuntime[] = [];

function trackRuntime(rt: StewardRuntime): StewardRuntime {
	activeRuntimes.push(rt);
	return rt;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function emitRackEvent(rt: StewardRuntime, member: string, event: RackEvent): void {
	for (const handler of rt.pool.eventHandlers) {
		handler(member, event);
	}
}

function freshGitRepo(prefix: string): string {
	const dir = freshTemplateRepo(`pi-steward-${prefix}`, { branch: "master", files: { "README.md": "# demo\n" }, userName: "Test", userEmail: "test@example.com" });
	cleanupDirs.push(dir);
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
	while (activeRuntimes.length > 0) {
		const rt = activeRuntimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
});

it("P0 regression: Boss wait() with 0 active members and 1 running bg_task stays waiting without false WAIT OVER until bg_task finishes", async () => {
	const dir = freshGitRepo("wait-p0-bg-only");
	const bossPayloads: string[] = [];
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-p0-bg",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);

	const started = rt.runBgTask("boss", {
		command: 'node -e "setTimeout(() => console.log(\'Tests  5 passed (5)\'), 300)"',
		label: "pnpm check",
	});
	expect(started.ok).toBe(true);
	const bgId = started.task!.id;

	// 1) Default wait() is allowed and entering waiting state triggers checkWaitStalls() without false WAIT OVER
	expect(rt.checkBossWait({ mode: "any" }, false)).toEqual({ allowed: true });
	expect(rt.checkBossWait({ mode: "any", bgTasks: [bgId] }, false)).toEqual({ allowed: true });
	expect(rt.checkBossWait({ mode: "any", bgTasks: ["bg-999"] }, false).allowed).toBe(false);

	rt.setBossState("waiting");
	// Visualization waitingTargetsMap never leaks synthetic __bg__: nodes
	expect(rt.waitingTargetsMap().get("boss")).toBeUndefined();
	// In-flight progress includes running bg_task for timeout wakes
	const progress = rt.formatActiveProgress("boss");
	expect(progress).toContain(`bg_task ${bgId}`);
	expect(progress).toContain("pnpm check");

	// Must NOT emit [steward WAIT OVER] while bg_task is running
	await new Promise((r) => setTimeout(r, 120));
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);

	// 2) Once bg_task finishes, Boss receives [BG TASK COMPLETE] and still zero spurious [steward WAIT OVER]
	await waitFor(() => bossPayloads.some((p) => p.includes(`[BG TASK COMPLETE] ${bgId}`)));
	await new Promise((r) => setTimeout(r, 80));
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);
	expect(bossPayloads.some((p) => p.includes(`[BG TASK COMPLETE] ${bgId}`))).toBe(true);
});

it("P0 regression: Manager wait() with 0 active subtasks and 1 running bg_task (plus Boss waiting on manager) emits no false WAIT OVER", async () => {
	const dir = freshGitRepo("wait-p0-mgr-bg");
	const bossPayloads: string[] = [];
	const memberInserts: Array<{ member: string; text: string }> = [];

	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-p0-mgr",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async (member, text) => {
		memberInserts.push({ member, text });
		return "";
	};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [{ name: "m1", codename: "Lin", role: "manager", department: "eng" }]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	const mgrGate = deferred();
	rt.pool.runTask = async () => {
		await mgrGate.promise;
		return { status: "done", text: "all checked" };
	};

	const mgrTask = await rt.createTask("m1", "Verify eng branch", "boss");
	const ensured = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
	expect(ensured.ok).toBe(true);

	const bgStart = rt.runBgTask("m1", {
		command: 'node -e "setTimeout(() => console.log(\'dept check ok\'), 300)"',
		label: "dept check",
	});
	expect(bgStart.ok).toBe(true);
	const bgId = bgStart.task!.id;

	// checkMemberWait validates runningBgTaskIds and events cleanly
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			runningBgTaskIds: new Set([bgId]),
			requestedBgTasks: [bgId],
			delegatedTasks: [],
		}),
	).toEqual({ allowed: true });
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			runningBgTaskIds: new Set([bgId]),
			requestedBgTasks: ["bg-999"],
			delegatedTasks: [],
		}).allowed,
	).toBe(false);
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			runningBgTaskIds: new Set([bgId]),
			requestedEvents: ["bg_complete"],
			delegatedTasks: [],
		}),
	).toEqual({ allowed: true });
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			runningBgTaskIds: new Set([bgId]),
			requestedEvents: ["delivery"],
			delegatedTasks: [],
		}).allowed,
	).toBe(false);

	// Both manager (waiting on its bg_task) and Boss (waiting on manager's task) enter waiting state
	emitRackEvent(rt, "m1", { kind: "waiting", generation: 1 });
	rt.setBossState("waiting");
	await new Promise((r) => setTimeout(r, 120));

	expect(memberInserts.some((m) => m.text.includes("[steward WAIT OVER]"))).toBe(false);
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);

	// bg_task finishes and wakes m1 directly
	await waitFor(() => memberInserts.some((m) => m.member === "m1" && m.text.includes(`[BG TASK COMPLETE] ${bgId}`)));
	expect(memberInserts.some((m) => m.text.includes("[steward WAIT OVER]"))).toBe(false);

	// Clean up in-flight manager task
	mgrGate.resolve();
	await rt.settlePending(5_000);
	expect(mgrTask.taskId).toBeTruthy();
});

it("mode=all converges member tasks + bgTasks together, breaks immediately on bg failure, and settles cleanly on bg cancel", async () => {
	const dir = freshGitRepo("wait-all-mixed");
	const bossPayloads: string[] = [];
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-all-mixed",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);

	const gate1 = deferred();
	rt.pool.runTask = async () => {
		await gate1.promise;
		return { status: "done", text: "worker finished" };
	};

	// Part 1: tasks + bgTasks convergence with mode="all"
	const task = await rt.createTask("w1", "Build feature", "boss");
	const bg1 = rt.runBgTask("boss", {
		command: 'node -e "setTimeout(() => console.log(\'bg1 passed\'), 350)"',
		label: "suite-1",
	});
	expect(bg1.ok).toBe(true);
	const bg1Id = bg1.task!.id;

	expect(rt.checkBossWait({ mode: "all", tasks: [task.taskId], bgTasks: [bg1Id] }, false)).toEqual({ allowed: true });
	const armed = rt.armWaitBarrier("boss", { mode: "all", tasks: [task.taskId], bgTasks: [bg1Id] });
	expect(armed.armed).toBe(true);
	expect(armed.tracking).toEqual([task.taskId, bg1Id]);

	rt.setBossState("waiting");
	// Finish worker first — receipt must buffer until bg1 also finishes
	gate1.resolve();
	await rt.settlePending(5_000);
	expect(bossPayloads.length).toBe(0);

	// Now bg1 finishes -> merged batch wakes Boss ONCE containing both receipts
	await waitFor(() => bossPayloads.length === 1);
	expect(bossPayloads[0]).toContain("[steward batch receipt] all 2 awaited tasks completed");
	expect(bossPayloads[0]).toContain(task.taskId);
	expect(bossPayloads[0]).toContain(`[BG TASK COMPLETE] ${bg1Id}`);

	// Part 2: mode="all" without explicit ids tracks both own member task + own bg_task, and bg failure breaks early
	bossPayloads.length = 0;
	rt.setBossState("running");
	const gate2 = deferred();
	rt.pool.runTask = async () => {
		await gate2.promise;
		return { status: "done", text: "worker2 finished" };
	};
	const task2 = await rt.createTask("w1", "Second feature", "boss");
	const bgFail = rt.runBgTask("boss", {
		command: 'node -e "setTimeout(() => { console.error(\'boom\'); process.exit(2); }, 150)"',
		label: "failing-suite",
	});
	expect(bgFail.ok).toBe(true);
	const bgFailId = bgFail.task!.id;

	const armedAuto = rt.armWaitBarrier("boss", { mode: "all" });
	expect(armedAuto.armed).toBe(true);
	expect(armedAuto.tracking).toContain(task2.taskId);
	expect(armedAuto.tracking).toContain(bgFailId);

	rt.setBossState("waiting");
	await waitFor(() => bossPayloads.some((p) => p.includes(`[BG TASK FAILED] ${bgFailId}`)));
	// Broke barrier immediately while task2 is still running
	expect(rt.checkBossWait({ mode: "any", tasks: [task2.taskId] }, false)).toEqual({ allowed: true });

	gate2.resolve();
	await rt.settlePending(5_000);

	// Part 3: cancelling the sole bg_task tracked by mode="all" settles the barrier and notifies Boss
	bossPayloads.length = 0;
	rt.setBossState("running");
	const bgCancel = rt.runBgTask("boss", {
		command: 'node -e "setTimeout(() => {}, 30000)"',
		label: "long-suite",
	});
	expect(bgCancel.ok).toBe(true);
	const bgCancelId = bgCancel.task!.id;
	const armedBgOnly = rt.armWaitBarrier("boss", { mode: "all", bgTasks: [bgCancelId] });
	expect(armedBgOnly.armed).toBe(true);
	expect(armedBgOnly.tracking).toEqual([bgCancelId]);
	rt.setBossState("waiting");

	const cancelRes = rt.runBgTask("boss", { action: "cancel", id: bgCancelId });
	expect(cancelRes.ok).toBe(true);
	await waitFor(() => bossPayloads.some((p) => p.includes(`background task ${bgCancelId} cancelled`)));
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);
});

it("events filter buffers non-matching progress/talk updates without waking early and flushes them on matching delivery/bg_complete", async () => {
	const dir = freshGitRepo("wait-events-filter");
	const bossPayloads: string[] = [];
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-events",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	// With nothing running, events filter refuses wait immediately
	expect(rt.checkBossWait({ mode: "any", events: ["delivery", "blocker", "bg_complete"] }, false).allowed).toBe(false);

	const workerGate = deferred();
	rt.pool.runTask = async () => {
		await workerGate.promise;
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Audit module", "boss");

	// With only a member task running and 0 bg_tasks, events=["bg_complete"] is refused
	expect(rt.checkBossWait({ mode: "any", events: ["bg_complete"] }, false).allowed).toBe(false);
	// But events=["delivery", "blocker", "bg_complete"] is allowed because a member task is in flight
	expect(rt.checkBossWait({ mode: "any", events: ["delivery", "blocker", "bg_complete"] }, false)).toEqual({ allowed: true });

	const bg = rt.runBgTask("boss", {
		command: 'node -e "setTimeout(() => console.log(\'bg check passed\'), 350)"',
		label: "bg-audit",
	});
	expect(bg.ok).toBe(true);
	const bgId = bg.task!.id;

	const armed = rt.armWaitBarrier("boss", { mode: "any", events: ["delivery", "blocker", "bg_complete"] });
	expect(armed.armed).toBe(true);
	rt.setBossState("waiting");

	// Non-matching progress report and talk must buffer without waking Boss
	emitRackEvent(rt, "w1", {
		kind: "report",
		generation: 1,
		reportKind: "progress",
		taskId: task.taskId,
		text: "halfway through scanning",
		escalate: false,
	});
	await rt.sendTalk("w1", "boss", "quick FYI note", task.taskId);
	await new Promise((r) => setTimeout(r, 80));
	expect(bossPayloads.length).toBe(0);

	// When bg_task completes, it matches "bg_complete" and flushes buffered progress + talk + bg receipt together
	await waitFor(() => bossPayloads.length === 1);
	expect(bossPayloads[0]).toContain("[steward wait wake]");
	expect(bossPayloads[0]).toContain("halfway through scanning");
	expect(bossPayloads[0]).toContain("quick FYI note");
	expect(bossPayloads[0]).toContain(`[BG TASK COMPLETE] ${bgId}`);

	// Also verify bg_failed-only filter: when the sole bg_task passes, checkWaitStalls wakes cleanly with the buffered receipt
	bossPayloads.length = 0;
	rt.setBossState("running");
	workerGate.resolve();
	await rt.settlePending(5_000);
	rt.flushFollowUps("boss");
	bossPayloads.length = 0;

	const bgPass = rt.runBgTask("boss", {
		command: 'node -e "setTimeout(() => console.log(\'all green\'), 150)"',
		label: "green-check",
	});
	expect(bgPass.ok).toBe(true);
	const bgPassId = bgPass.task!.id;

	expect(rt.checkBossWait({ mode: "any", events: ["bg_failed"] }, false)).toEqual({ allowed: true });
	rt.armWaitBarrier("boss", { mode: "any", events: ["bg_failed"] });
	rt.setBossState("waiting");

	await waitFor(() => bossPayloads.some((p) => p.includes(`[BG TASK COMPLETE] ${bgPassId}`)));
	expect(bossPayloads[0]).toContain("[steward WAIT OVER]");
	expect(bossPayloads[0]).toContain(`[BG TASK COMPLETE] ${bgPassId}`);
});

it("pending human hire approval keeps Boss wait() alive without false WAIT OVER and wakes on approval event", async () => {
	const dir = freshGitRepo("wait-approval");
	const bossPayloads: string[] = [];
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-approval",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	const pendingReq: HireRequest = {
		version: 1,
		id: "hire-test-1",
		kind: "hire",
		status: "pending",
		requestedAt: Date.now(),
		reason: "initial team",
		first: true,
		members: [{ name: "w1", codename: "Ada", role: "worker", department: "" }],
	};
	saveApproval(rt.paths, pendingReq);

	expect(rt.checkBossWait({ mode: "any" }, false)).toEqual({ allowed: true });
	expect(rt.checkBossWait({ mode: "any", events: ["approval"] }, false)).toEqual({ allowed: true });

	rt.armWaitBarrier("boss", { mode: "any", events: ["approval"] });
	rt.setBossState("waiting");
	await new Promise((r) => setTimeout(r, 100));
	expect(bossPayloads.length).toBe(0);

	// Approval decision wakes Boss
	rt.announceToBoss("[from steward]\n[Hire approval] Approved hire-test-1", false, {
		eventType: "approval",
		guard: { category: "system", emittedAt: Date.now() },
	});
	expect(bossPayloads.length).toBe(1);
	expect(bossPayloads[0]).toContain("[Hire approval] Approved hire-test-1");
});

it("createWaitTool passes bgTasks and deduplicated events into startWait and formats clear feedback", async () => {
	const seen: WaitRequest[] = [];
	const tool = createWaitTool(
		"boss",
		(req) => {
			seen.push(req);
			if (req.mode === "all") return { tracking: [...(req.tasks ?? []), ...(req.bgTasks ?? [])] };
			return undefined;
		},
		() => 1_800_000,
	);

	const resAll = await tool.execute(
		"tc-1",
		{ targets: ["t-1", "bg-2"], mode: "all" },
		undefined,
		undefined,
		{} as never,
	);
	expect(seen[0]).toEqual({ seconds: 1800, tasks: ["t-1"], bgTasks: ["bg-2"], mode: "all" });
	expect((resAll.content[0] as { text: string }).text).toContain("t-1, bg-2");
	expect((resAll.content[0] as { text: string }).text).toContain("built-in 30m fallback wake");

	const resEvents = await tool.execute(
		"tc-2",
		{ events: ["delivery", "blocker", "bg_complete", "delivery"] },
		undefined,
		undefined,
		{} as never,
	);
	expect(seen[1]).toEqual({
		seconds: 1800,
		events: ["delivery", "blocker", "bg_complete"],
		mode: "any",
	});
	expect((resEvents.content[0] as { text: string }).text).toContain("Waiting for events [delivery, blocker, bg_complete]");
});

it("manager wait_barrier with events filter buffers subordinate progress/talk and flushes on bg_complete", async () => {
	const dir = freshGitRepo("wait-mgr-events");
	const memberInserts: Array<{ member: string; text: string }> = [];
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-mgr-events",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async (member, text) => {
		memberInserts.push({ member, text });
		return "";
	};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "eng" },
		{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	const subGate = deferred();
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			await subGate.promise;
			return { status: "done", text: "sub done" };
		}
		return { status: "done", text: "mgr done" };
	};

	const subTask = await rt.createTask("w1", "Subordinate work", "m1");
	const ensured = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
	expect(ensured.ok).toBe(true);
	const bgStart = rt.runBgTask("m1", {
		command: 'node -e "setTimeout(() => console.log(\'mgr bg ok\'), 300)"',
		label: "mgr-check",
	});
	expect(bgStart.ok).toBe(true);
	const bgId = bgStart.task!.id;

	// Manager arms event-filtered wait via rack wait_barrier event and enters waiting
	emitRackEvent(rt, "m1", {
		kind: "wait_barrier",
		generation: 1,
		mode: "any",
		events: ["delivery", "bg_complete"],
	});
	emitRackEvent(rt, "m1", { kind: "waiting", generation: 1 });

	// Subordinate progress and talk must buffer instead of waking m1 early
	emitRackEvent(rt, "w1", {
		kind: "report",
		generation: 1,
		reportKind: "progress",
		taskId: subTask.taskId,
		text: "still compiling",
		escalate: false,
	});
	await rt.sendTalk("w1", "m1", "minor heads up", subTask.taskId);
	await new Promise((r) => setTimeout(r, 80));
	expect(memberInserts.filter((m) => m.member === "m1").length).toBe(0);

	// Manager's bg_task finishes -> matches "bg_complete" and flushes buffered updates + bg receipt together
	await waitFor(() => memberInserts.some((m) => m.member === "m1" && m.text.includes(`[BG TASK COMPLETE] ${bgId}`)));
	const flushed = memberInserts.find((m) => m.member === "m1" && m.text.includes(`[BG TASK COMPLETE] ${bgId}`))!.text;
	expect(flushed).toContain("[steward wait wake]");
	expect(flushed).toContain("still compiling");
	expect(flushed).toContain("minor heads up");

	subGate.resolve();
	await rt.settlePending(5_000);
});

it("P0 regression: wait() / wait({ targets: [wfId] }) / wait({ targets: [wfId], mode: 'all' }) stay waiting while a workflow { run } node is running after worker goes idle (no false WAIT OVER)", async () => {
	const dir = freshGitRepo("wait-p0-run-node");
	const bossPayloads: string[] = [];
	const gates = new Map<string, ReturnType<typeof deferred<void>>>();
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-p0-run",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberWriteScope = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member) => {
		const g = deferred();
		gates.set(member, g);
		await g.promise;
		return { status: "done", text: `${member} done` };
	};

	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	const created = await rt.createWf("boss", {
		name: "Write then long run gate",
		nodes: {
			write: { target: "w1", goal: "Edit file" },
			check: { run: ['node -e "setTimeout(() => console.log(\'gate ok\'), 450)"'] },
		},
		edges: ["write -> check"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfIds![0]!;

	await waitFor(() => Boolean(readWorkflowLedger(rt.paths).workflows[wfId]?.nodes.write?.taskId));
	const writeTaskId = readWorkflowLedger(rt.paths).workflows[wfId]!.nodes.write!.taskId!;
	writeFileSync(join(rt.worktreeOf(wfId)!.path, "README.md"), "# updated\n");

	// Worker delivers and immediately finishes its turn (goes idle), transitioning pipeline into `{ run }` gate.
	const deliverRes = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: `req-${writeTaskId}`,
		generation: 1,
		taskId: writeTaskId,
		expectedVersion: 1,
		fields: normalizeDeliverableFields({ summary: "Edited README" }),
		body: "## Summary\nEdited README\n",
	});
	expect(deliverRes.ok, deliverRes.text).toBe(true);
	gates.get("w1")?.resolve();
	emitRackEvent(rt, "w1", { kind: "settled", generation: 1 });

	// Confirm the worker is idle and `{ run }` node `check` is running.
	await waitFor(() => readWorkflowLedger(rt.paths).workflows[wfId]?.nodes.check?.state === "running");

	// 1) Plain wait(), targeted mode="any", targeted mode="all", and events=["stalled"] are all allowed and
	// MUST NOT trigger `[steward WAIT OVER]` while `check` is running!
	expect(rt.checkBossWait({ mode: "any" }, false)).toEqual({ allowed: true });
	expect(rt.checkBossWait({ mode: "any", tasks: [wfId] }, false)).toEqual({ allowed: true });
	expect(rt.checkBossWait({ mode: "all", tasks: [wfId] }, false)).toEqual({ allowed: true });
	expect(rt.checkBossWait({ mode: "any", events: ["stalled"] }, false)).toEqual({ allowed: true });

	// Check plain wait()
	rt.setBossState("waiting");
	rt.checkWaitStalls();
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);

	// Check events=["stalled"] wait
	rt.setBossState("running");
	rt.armWaitBarrier("boss", { mode: "any", events: ["stalled"] });
	rt.setBossState("waiting");
	rt.checkWaitStalls();
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);

	// Check targeted mode="all" wait on wfId (previously failed because wfId is not in `this.pending`!)
	rt.setBossState("running");
	const armedAll = rt.armWaitBarrier("boss", { mode: "all", tasks: [wfId] });
	expect(armedAll.armed).toBe(true);
	expect(armedAll.tracking).toEqual([wfId]);
	rt.setBossState("waiting");
	rt.checkWaitStalls();
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);

	// Wait for `{ run }` gate to finish -> wakes Boss cleanly with `[WF DONE]` and ZERO false `[steward WAIT OVER]`.
	await waitFor(() => bossPayloads.some((p) => p.includes("[WF DONE]") && p.includes(wfId)));
	await new Promise((r) => setTimeout(r, 80));
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);
	expect(bossPayloads.filter((p) => p.includes("[WF DONE]")).length).toBe(1);
});

it("department workflow running { run } node keeps both waiting manager and waiting boss alive without false WAIT OVER, while real m1 <-> w1 workflow deadlock is still detected", async () => {
	const dir = freshGitRepo("wait-dept-run-and-deadlock");
	const bossPayloads: string[] = [];
	const memberInserts: Array<{ member: string; text: string }> = [];
	const gates = new Map<string, ReturnType<typeof deferred<void>>>();
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-dept-run",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async (member, text) => {
		memberInserts.push({ member, text });
		return "";
	};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberWriteScope = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member) => {
		const g = deferred();
		gates.set(member, g);
		await g.promise;
		return { status: "done", text: `${member} done` };
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "m1", codename: "Mgr", role: "manager", department: "eng" },
		{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
		{ name: "w2", codename: "Bo", role: "worker", department: "eng" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	expect(rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" }).ok).toBe(true);
	const deptWf = await rt.createWf("m1", {
		name: "Dept check",
		nodes: {
			write: { target: "w1", goal: "Fix eng file" },
			check: { run: ['node -e "setTimeout(() => console.log(\'dept gate ok\'), 400)"'] },
		},
		edges: ["write -> check"],
	});
	expect(deptWf.ok, deptWf.message).toBe(true);
	const wfId = deptWf.wfIds![0]!;

	await waitFor(() => Boolean(readWorkflowLedger(rt.paths).workflows[wfId]?.nodes.write?.taskId));
	const writeTaskId = readWorkflowLedger(rt.paths).workflows[wfId]!.nodes.write!.taskId!;
	writeFileSync(join(rt.worktreeOf(wfId)!.path, "README.md"), "# dept change\n");
	const deliv = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: `req-${writeTaskId}`,
		generation: 1,
		taskId: writeTaskId,
		expectedVersion: 1,
		fields: normalizeDeliverableFields({ summary: "Dept edit" }),
		body: "## Summary\nDept edit\n",
	});
	expect(deliv.ok, deliv.text).toBe(true);
	gates.get("w1")?.resolve();
	emitRackEvent(rt, "w1", { kind: "settled", generation: 1 });

	await waitFor(() => readWorkflowLedger(rt.paths).workflows[wfId]?.nodes.check?.state === "running");

	// Both m1 and Boss enter waiting while ONLY m1's dept workflow `{ run }` node is running.
	emitRackEvent(rt, "m1", { kind: "waiting", generation: 1 });
	rt.setBossState("waiting");
	rt.checkWaitStalls();
	expect(bossPayloads.some((p) => p.includes("[steward WAIT OVER]"))).toBe(false);
	expect(memberInserts.some((m) => m.text.includes("[steward WAIT OVER]"))).toBe(false);

	// When dept `{ run }` finishes, m1 receives `[WF DONE]` (no false WAIT OVER for m1 or Boss).
	await waitFor(() => memberInserts.some((m) => m.member === "m1" && m.text.includes("[WF DONE]")));
	expect(memberInserts.some((m) => m.text.includes("[steward WAIT OVER]"))).toBe(false);

	// Part 2: Real circular deadlock (`m1` waits on dept workflow whose agent node `w2` asks `m1` and waits)
	// MUST STILL be caught by `detectWaitStalls`!
	await rt.settlePending(5_000);
	await rt.finishWf("m1", { wfId, merge: true });
	memberInserts.length = 0;
	emitRackEvent(rt, "m1", { kind: "agent_start", generation: 1 });
	rt.setBossState("running");
	const dlWf = await rt.createWf("m1", {
		name: "Deadlock test",
		nodes: { step: { target: "w2", goal: "Needs m1 input", readOnly: true } },
	});
	expect(dlWf.ok, dlWf.message).toBe(true);
	const dlWfId = dlWf.wfIds![0]!;
	await waitFor(() => Boolean(readWorkflowLedger(rt.paths).workflows[dlWfId]?.nodes.step?.taskId));
	const dlTaskId = readWorkflowLedger(rt.paths).workflows[dlWfId]!.nodes.step!.taskId!;

	// w2 talks to m1 (awaiting reply from m1) and enters waiting; m1 arms targeted wait on dlWfId and enters waiting.
	rt.noteAwaitingReply("w2", "m1");
	emitRackEvent(rt, "w2", { kind: "waiting", generation: 1 });
	rt.armWaitBarrier("m1", { mode: "any", tasks: [dlWfId] });
	emitRackEvent(rt, "m1", { kind: "waiting", generation: 1 });
	rt.checkWaitStalls();

	await waitFor(() => memberInserts.some((m) => m.member === "m1" && m.text.includes("[steward DEADLOCK WARNING]")));
	gates.get("w2")?.resolve();
	await rt.finishWf("m1", { wfId: dlWfId, outcome: "cancelled" });
	void dlTaskId;
});

it("wait({ targets: [wfA], events: ['delivery', 'blocker'] }) buffers unrelated wfB delivery and internal progress, waking when wfA delivers", async () => {
	const dir = freshGitRepo("wait-targeted-any");
	const bossPayloads: string[] = [];
	const gates = new Map<string, ReturnType<typeof deferred<void>>>();
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-target-any",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberWriteScope = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member) => {
		const g = deferred();
		gates.set(member, g);
		await g.promise;
		return { status: "done", text: `${member} done` };
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	const created = await rt.createWf("boss", {
		nodes: {
			a: { target: "w1", goal: "Task A", readOnly: true },
			b: { target: "w2", goal: "Task B", readOnly: true },
		},
	});
	expect(created.ok, created.message).toBe(true);
	expect(created.wfIds?.length).toBe(2);
	const wfA = created.wfIds!.find((id) => Boolean(readWorkflowLedger(rt.paths).workflows[id]?.nodes.a))!;
	const wfB = created.wfIds!.find((id) => Boolean(readWorkflowLedger(rt.paths).workflows[id]?.nodes.b))!;

	await waitFor(
		() =>
			Boolean(readWorkflowLedger(rt.paths).workflows[wfA]?.nodes.a?.taskId) &&
			Boolean(readWorkflowLedger(rt.paths).workflows[wfB]?.nodes.b?.taskId),
	);
	const taskA = readWorkflowLedger(rt.paths).workflows[wfA]!.nodes.a!.taskId!;
	const taskB = readWorkflowLedger(rt.paths).workflows[wfB]!.nodes.b!.taskId!;

	// Boss watches ONLY wfA for delivery/blocker in default mode="any".
	const armed = rt.armWaitBarrier("boss", { mode: "any", tasks: [wfA], events: ["delivery", "blocker"] });
	expect(armed.armed).toBe(true);
	expect(armed.tracking).toEqual([wfA]);
	rt.setBossState("waiting");

	// 1) Progress report on wfA buffers (doesn't match delivery/blocker)
	emitRackEvent(rt, "w1", {
		kind: "report",
		generation: 1,
		reportKind: "progress",
		taskId: taskA,
		text: "wfA halfway",
		escalate: false,
	});
	// 2) Unwatched wfB completes -> buffers instead of waking Boss early!
	const delivB = await rt.handleMemberRpc("w2", {
		kind: "deliver",
		requestId: `req-${taskB}`,
		generation: 1,
		taskId: taskB,
		expectedVersion: 1,
		fields: normalizeDeliverableFields({ summary: "Task B done" }),
		body: "## Summary\nTask B done\n",
	});
	expect(delivB.ok, delivB.text).toBe(true);
	gates.get("w2")?.resolve();
	emitRackEvent(rt, "w2", { kind: "settled", generation: 1 });
	await new Promise((r) => setTimeout(r, 80));
	expect(bossPayloads.length).toBe(0);

	// 3) Watched wfA completes -> immediately wakes Boss with wfA + buffered wfB
	// (stale pre-completion progress on wfA is cleanly evicted by live-receipt filtering)!
	const delivA = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: `req-${taskA}`,
		generation: 1,
		taskId: taskA,
		expectedVersion: 1,
		fields: normalizeDeliverableFields({ summary: "Task A done" }),
		body: "## Summary\nTask A done\n",
	});
	expect(delivA.ok, delivA.text).toBe(true);
	gates.get("w1")?.resolve();
	emitRackEvent(rt, "w1", { kind: "settled", generation: 1 });

	await waitFor(() => bossPayloads.length === 1);
	expect(bossPayloads[0]).toContain("[steward wait wake]");
	expect(bossPayloads[0]).toContain(wfA);
	expect(bossPayloads[0]).toContain(wfB);
	expect(bossPayloads[0]).not.toContain("wfA halfway");
});


it("rack wait_barrier protocol carries idleTimeoutMs and treats a bare idleTimeoutMs wait as host-visible", () => {
	expect(memberWaitNeedsHostNotice({ idleTimeoutMs: 1_000 })).toBe(true);
	expect(memberWaitNeedsHostNotice({})).toBe(false);
	expect(memberWaitNeedsHostNotice({ mode: "all" })).toBe(true);
	expect(buildWaitBarrierEvent({ role: "manager", generation: 2, tasks: ["t-1"], idleTimeoutMs: 1_000 })).toEqual({
		kind: "wait_barrier",
		generation: 2,
		mode: "any",
		tasks: ["t-1"],
		idleTimeoutMs: 1_000,
	});
	const workerEvent = buildWaitBarrierEvent({
		role: "worker",
		generation: 1,
		tasks: ["t-other"],
		events: ["stalled"],
		idleTimeoutMs: 1_000,
	});
	expect(workerEvent.tasks).toBeUndefined();
	expect(workerEvent.events).toEqual(["stalled"]);
	expect(workerEvent.idleTimeoutMs).toBe(1_000);
});

it("manager wait idleTimeoutMs polls host stall detection within the watched scope and clears on lifecycle events", async () => {
	const dir = freshGitRepo("wait-mgr-idle-stall");
	const memberInserts: Array<{ member: string; text: string }> = [];
	const gates = new Map<string, ReturnType<typeof deferred<void>>>();
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "[REDACTED]",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async (member, text) => {
		memberInserts.push({ member, text });
		return "";
	};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.runTask = async (member) => {
		await gates.get(member)?.promise;
		return { status: "done", text: `${member} done` };
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "eng" },
		{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
		{ name: "w2", codename: "Bea", role: "worker", department: "eng" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.start();
	const ensured = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
	expect(ensured.ok).toBe(true);

	gates.set("w1", deferred());
	gates.set("w2", deferred());
	const t1 = await rt.talk("w1", "stalled subordinate one", false, "m1");
	const t2 = await rt.talk("w2", "stalled subordinate two", false, "m1");
	await waitFor(() => rt.tracker.get("w1")?.state === "running" && rt.tracker.get("w2")?.state === "running");
	rt.tracker.get("w1")!.lastEventAt = Date.now() - 10_000;
	rt.tracker.get("w2")!.lastEventAt = Date.now() - 10_000;

	// Default idle threshold resolution: events includes "stalled" without idleTimeoutMs arms the 5m default.
	emitRackEvent(rt, "m1", { kind: "wait_barrier", generation: 1, mode: "any", events: ["stalled"] });
	const watcher = (rt as unknown as { waitInspector: { idleStallWatchers: Map<string, { idleTimeoutMs: number }> } })
		.waitInspector.idleStallWatchers.get("m1");
	expect(watcher?.idleTimeoutMs).toBe(DEFAULT_WAIT_IDLE_TIMEOUT_MS);
	emitRackEvent(rt, "m1", { kind: "wait_timeout", generation: 1 });
	await new Promise((r) => setTimeout(r, 50));

	// Scope: only t1 is watched even though both subordinates are stalled; the stall card names Ada (w1) only.
	memberInserts.length = 0;
	emitRackEvent(rt, "m1", {
		kind: "wait_barrier",
		generation: 1,
		mode: "any",
		tasks: [t1.taskId],
		events: ["stalled"],
		idleTimeoutMs: 1_000,
	});
	emitRackEvent(rt, "m1", { kind: "waiting", generation: 1 });
	await waitFor(() => memberInserts.some((m) => m.member === "m1" && m.text.includes("[STALLED]")), 2_500);
	const stallMessage = memberInserts.find((m) => m.member === "m1" && m.text.includes("[STALLED]"))!.text;
	expect(stallMessage).toContain("Ada (w1)");
	expect(stallMessage).not.toContain("Bea (w2)");

	// Lifecycle: wait_timeout, request_start, and settled all clear the watcher so a later stall cannot wake again.
	const stallCount = () => memberInserts.filter((m) => m.member === "m1" && m.text.includes("[STALLED]")).length;
	for (const clearEvent of [
		{ kind: "wait_timeout", generation: 1 } as const,
		{ kind: "request_start", generation: 1 } as const,
		{ kind: "settled", generation: 1 } as const,
	]) {
		const before = stallCount();
		emitRackEvent(rt, "m1", {
			kind: "wait_barrier",
			generation: 1,
			mode: "any",
			tasks: [t2.taskId],
			events: ["stalled"],
			idleTimeoutMs: 1_000,
		});
		emitRackEvent(rt, "m1", clearEvent);
		await new Promise((r) => setTimeout(r, 700));
		expect(stallCount()).toBe(before);
	}
	const watchers = (rt as unknown as { waitInspector: { idleStallWatchers: Map<string, unknown> } }).waitInspector
		.idleStallWatchers;
	emitRackEvent(rt, "m1", {
		kind: "wait_barrier",
		generation: 1,
		mode: "any",
		tasks: [t2.taskId],
		events: ["stalled"],
		idleTimeoutMs: 1_000,
	});
	expect(watchers.has("m1")).toBe(true);
	await rt.stopAndWait();
	expect(watchers.has("m1")).toBe(false);
	gates.get("w1")?.resolve();
	gates.get("w2")?.resolve();
});
