import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkMemberWait, type RackEvent } from "../../src/rack/rack-protocol.ts";
import { saveApproval, type HireRequest } from "../../src/team/approval.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createWaitTool } from "../../src/tools/wait.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { WaitRequest } from "../../src/workflow/wait-barrier.ts";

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

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-steward-${prefix}-`));
	cleanupDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test");
	gitIn(dir, "config", "user.email", "test@example.com");
	writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
	gitIn(dir, "add", "README.md");
	gitIn(dir, "commit", "-m", "init");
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
		{ tasks: ["t-1"], bgTasks: ["bg-2"], mode: "all" },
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
