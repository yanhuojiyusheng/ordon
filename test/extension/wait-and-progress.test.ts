import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load5 from "../../src/rack/rack-protocol.ts";
import * as __load3 from "../../src/tools/member/report.ts";
import * as __load0 from "../../src/tools/wait.ts";
import * as __load1 from "../../src/workflow/handover.ts";
import * as __load4 from "../../src/workflow/report.ts";
import * as __load2 from "../../src/workflow/wait-barrier.ts";
import * as __load6 from "../../src/extension/steward.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { freshTemplateRepo } from "../helpers/fixture.ts";
import { BossDeliveryRecord, MemberMessage, TOOL_CTX, deferred, eventOfKind, hireStaff, internals, isWellFormed, mustGet, mustIndex, toolDetails } from "./_receipt-fixture.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import type { WaitRequest } from "../../src/workflow/wait-barrier.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";


it("aggregate wait: boss mode=all merges several parallel regular receipts and wakes exactly once when all finish", async () => {
	const { createWaitTool } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-boss-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker" },
			{ name: "w2", codename: "Blair", role: "worker" },
		]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
			},
		});
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			const gate = gates.get(member);
			if (gate) await gate.promise;
			return { status: "done", text: `${member} completed` };
		};

		// With no in-flight task, mode=all skips the sleep (no terminate) and the default fallback window is one hour (3600s).
		const seenRequests: WaitRequest[] = [];
		const waitTool = createWaitTool("boss", (req) => {
			seenRequests.push(req);
			const armed = runtime.armWaitBarrier("boss", req);
			return armed.skipped ? { skipped: true } : armed.armed ? { tracking: armed.tracking } : undefined;
		});
		const skipped = await waitTool.execute("w0", { mode: "all" }, undefined, undefined, TOOL_CTX);
		expect(!("terminate" in skipped) && toolDetails(skipped).skipped === true, "with no in-flight task it should skip waiting without ending the turn").toBeTruthy();
		expect(seenRequests[0]?.seconds, `the default built-in wake duration should be 3600 seconds (1 hour), actual ${seenRequests[0]?.seconds}`).toBe(3600);

		// Dispatch two parallel tasks, then arm a mode=all aggregation barrier (no tasks argument tracks every boss in-flight task automatically).
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "edit file A");
		const r2 = await runtime.talk("w2", "edit file B");
		const waitRes = await waitTool.execute("w1", { mode: "all" }, undefined, undefined, TOOL_CTX);
		expect(waitRes.terminate === true && (toolDetails(waitRes).tracking as readonly string[] | undefined)?.length === 2, `both in-flight tasks should be tracked: ${JSON.stringify(waitRes)}`).toBeTruthy();

		// The first task finishes: buffered, boss not woken.
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(delivered.length, `the first regular completion should be buffered, actually delivered: ${JSON.stringify(delivered)}`).toBe(0);

		// The second task finishes: the two merge into one batch receipt and boss wakes once.
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		expect(delivered.length, `all completions should merge into 1 delivery, actual ${delivered.length}`).toBe(1);
		expect(delivered[0]?.delivery, "a regular batch receipt still goes through queue in auto mode").toBe("queue");
		expect(delivered[0]?.text.includes("batch receipt") && delivered[0]?.text.includes(r1.taskId) && delivered[0]?.text.includes(r2.taskId), `the batch receipt should contain both tasks' content: ${delivered[0]?.text}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("aggregate wait: failure alerts and timeouts flush buffered receipts immediately without losing messages", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-urgent-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker" },
			{ name: "w2", codename: "Blair", role: "worker" },
		]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const gates = new Map();
		let w2Outcome: TaskOutcome = { status: "failed", text: "", error: "test failed" };
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
			},
		});
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member).promise;
			return member === "w1" ? { status: "done", text: "w1 completed normally" } : w2Outcome;
		};

		// Scenario 1: w1 finishes first and is buffered; w2 failing breaks the barrier immediately and delivers the merged receipt via steer.
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const t1 = await runtime.talk("w1", "step one");
		const t2 = await runtime.talk("w2", "step two");
		expect(runtime.armWaitBarrier("boss", { tasks: [t1.taskId, t2.taskId], mode: "all" }).armed, "the barrier should be armed").toBeTruthy();
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(delivered.length, "the w1 completion should buffer first").toBe(0);
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		// Per-item urgency: the buffered normal completion keeps its queue delivery (no upgrade to steer) and only the failure steers; the early-wake header
		// rides on the first copy, so both bodies come out together in the same turn.
		expect(
			delivered.length === 2 && delivered[0]?.delivery === "queue" && delivered[1]?.delivery === "steer",
			`a failure must steer while the buffered receipt stays queued: ${JSON.stringify(delivered)}`,
		).toBeTruthy();
		expect(
			delivered[0]?.text.includes("w1 completed normally") && delivered[1]?.text.includes("test failed"),
			`the buffered receipt and the failure details must come out together: ${JSON.stringify(delivered.map((entry) => entry.text))}`,
		).toBeTruthy();

		// Scenario 2: a timeout release flushes the collected receipts and marks the tasks still in flight.
		delivered.length = 0;
		w2Outcome = { status: "done", text: "w2 finished late" };
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const t3 = await runtime.talk("w1", "step three");
		const t4 = await runtime.talk("w2", "step four");
		runtime.armWaitBarrier("boss", { tasks: [t3.taskId, t4.taskId], mode: "all" });
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(delivered.length, "it should buffer before the deadline").toBe(0);
		const flushed = runtime.releaseWaitBarrier("boss", "timeout", true);
		expect(flushed.delivered && flushed.remaining.includes(t4.taskId), `on timeout it should flush the buffer and list in-flight tasks: ${JSON.stringify(flushed)}`).toBeTruthy();
		expect(delivered.length === 1 && delivered[0]?.text.includes(t3.taskId) && delivered[0]?.text.includes(t4.taskId), `the timeout message should include received and in-flight items: ${delivered[0]?.text}`).toBeTruthy();
		expect(delivered[0]?.text.includes("Handle/verify what has arrived first") && delivered[0]?.text.includes("still in flight"), `with a partial timeout it should say to handle the received part first and attach remaining progress: ${delivered[0]?.text}`).toBeTruthy();
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		expect(delivered.length === 2 && delivered[1]?.text.includes("w2 finished late"), "after the barrier lifts a late receipt delivers as usual").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("aggregate wait: a manager aggregates report receipts through wait_barrier and buffers move to the department handover book when it departs", async () => {
	const { readHandover } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-mgr-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const toManager: MemberMessage[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member).promise;
			return { status: "done", text: `${member} submitted` };
		};
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();

		// The manager dispatches two jobs and then arms mode=all through the rack wait_barrier event.
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "implementation A", false, "m1");
		const r2 = await runtime.talk("w2", "implementation B", false, "m1");
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "event handler");
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r1.taskId, r2.taskId] });

		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(toManager.length, `the manager barrier should buffer the first report receipt: ${JSON.stringify(toManager)}`).toBe(0);

		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		expect(toManager.length === 1 && toManager[0]?.name === "m1", `the manager should be woken once with merged receipts: ${JSON.stringify(toManager)}`).toBeTruthy();
		expect(toManager[0]?.text.includes(r1.taskId) && toManager[0]?.text.includes(r2.taskId), `the manager batch receipt should contain both tasks: ${toManager[0]?.text}`).toBeTruthy();

		// Scenario 2: the manager is paused while one receipt is buffered inside the barrier; the buffered receipt moves to the department handover ledger instead of being lost.
		toManager.length = 0;
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r3 = await runtime.talk("w1", "implementation C", false, "m1");
		const r4 = await runtime.talk("w2", "implementation D", false, "m1");
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r3.taskId, r4.taskId] });
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(toManager.length, "before departure r3 is still buffered").toBe(0);

		const fired = await runtime.fire(["m1"]);
		expect(fired.ok, `departing the manager failed: ${fired.message}`).toBeTruthy();
		const pendingHandover = readHandover(paths, "core");
		expect(pendingHandover.some((item) => item.taskId === r3.taskId), `when the manager departs buffered receipts should persist to the handover book: ${JSON.stringify(pendingHandover)}`).toBeTruthy();
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pipeline wait and stage progress: wait defaults to mode=any with no implicit aggregation, and report(kind=progress) uses the non-interrupting channel", async () => {
	const { resolveWaitMode } = __load2;
	const { createReportTool } = __load3;
	expect(resolveWaitMode({ tasks: ["t-1", "t-2"] }), "passing only tasks without mode should keep the default any").toBe("any");
	expect(resolveWaitMode({ tasks: ["t-1"], mode: "all" }), "only an explicit mode=all enables aggregation").toBe("all");

	const emitted: RackEvent[] = [];
	const reportTool = createReportTool(1, "worker", (event) => {
		emitted.push(event);
		return true;
	});
	const pRes = await reportTool.execute("r1", { text: "root cause located, moving to the fix", kind: "progress" }, undefined, undefined, TOOL_CTX);
	expect(pRes.details?.status === "submitted" && pRes.details.reportKind === "progress" && eventOfKind(emitted[0], "report", "progress event").reportKind === "progress", "progress should pass reportKind=progress through").toBeTruthy();
	const missingKind = await reportTool.execute("r2-missing", { text: "a submission that omits kind" }, undefined, undefined, TOOL_CTX);
	expect(missingKind.isError === true && emitted.length === 1, `a missing kind must be rejected, never defaulted to blocker: ${JSON.stringify(missingKind)}`).toBeTruthy();
	const bRes = await reportTool.execute("r2", { text: "blocked on missing credentials", kind: "blocker" }, undefined, undefined, TOOL_CTX);
	expect(bRes.details?.status === "submitted" && bRes.details.reportKind === "blocker" && eventOfKind(emitted[1], "report", "blocker event").reportKind === "blocker", "an explicit blocker should pass reportKind=blocker through").toBeTruthy();

	const dir = mkdtempSync(join(tmpdir(), "steward-progress-report-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker" },
		]);
		saveTeam(paths, team);

		const toBoss: BossDeliveryRecord[] = [];
		const toManager: MemberMessage[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				toBoss.push({ text, delivery });
			},
		});
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.start();

		const emit = mustIndex(runtime.pool.eventHandlers, 0, "event handler");
		// A member directly under boss sends progress -> queue (non-interrupting, woken as soon as idle); a blocker -> steer.
		emit("w2", { kind: "report", generation: 1, text: "core logic updated, starting unit tests", escalate: false, reportKind: "progress" });
		emit("w2", { kind: "report", generation: 1, text: "needs a decision on API compatibility", escalate: false, reportKind: "blocker" });
		expect(toBoss.length, `two messages should reach the boss, actual ${toBoss.length}`).toBe(2);
		expect(toBoss[0]?.delivery === "queue" && toBoss[0]?.text.includes("[progress from Blair]") && toBoss[0]?.text.includes("still running"), `stage progress should use queue with a progress header: ${JSON.stringify(toBoss[0])}`).toBeTruthy();
		expect(toBoss[1]?.delivery === "steer" && toBoss[1]?.text.includes("[reply from Blair]"), `a blocker report should use steer: ${JSON.stringify(toBoss[1])}`).toBeTruthy();

		// A department member's progress -> delivered straight to the manager and does not break the aggregation barrier the manager already armed.
		emit("w1", { kind: "report", generation: 1, text: "investigation done, about to edit auth.ts", escalate: false, reportKind: "progress" });
		expect(toManager.length === 1 && toManager[0]?.name === "m1" && toManager[0]?.text.includes("[progress from Alex]") && toManager[0]?.text.includes("still running"), `a department member's stage progress should reach the manager: ${JSON.stringify(toManager)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("wait timeout snapshot: formatActiveProgress and a manager's wait_timeout carry live progress of in-flight tasks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-progress-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker" },
		]);
		saveTeam(paths, team);

		const toManager: MemberMessage[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member).promise;
			return { status: "done", text: `${member} completed` };
		};
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.start();

		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "fix the core module", false, "m1");
		const r2 = await runtime.talk("w2", "fix the cli entry");

		// Simulate the rack reporting a member's current tool and preview.
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "event handler");
		emit("w1", { kind: "tool_start", tool: "edit", generation: 1 });
		emit("w1", { kind: "text_delta", text: "updating runtime.ts and preparing unit tests", generation: 1 });
		emit("w2", { kind: "tool_start", tool: "bash", generation: 1 });

		const bossSnapshot = runtime.formatActiveProgress("boss");
		expect(bossSnapshot.includes(r2.taskId) && bossSnapshot.includes("Blair(w2)") && bossSnapshot.includes("tool bash") && !bossSnapshot.includes(r1.taskId), `the boss snapshot should list only directly assigned in-flight tasks and tools: ${bossSnapshot}`).toBeTruthy();

		// Member previews are clipped within the budget too and never cut half an emoji (a bare slice leaves a lone surrogate): R-23.
		emit("w2", { kind: "text_delta", text: `${"y".repeat(59)}👩‍💻 tail`, generation: 1 });
		const longPreview = runtime.formatActiveProgress("boss").split("\n").find((line) => line.includes("recent: ")) ?? "";
		const previewText = longPreview.split("recent: ")[1] ?? "";
		expect(isWellFormed(previewText), `the member preview must not cut out a lone surrogate pair: ${JSON.stringify(previewText)}`).toBeTruthy();
		expect(previewText.length, `the member preview budget is unchanged: ${previewText.length}`).toBeLessThanOrEqual(60);

		// An empty suffix must not waste a cell of budget: clipText reserves room for the suffix's real length (R-23 follow-up fix).
		const { clipText } = __load4;
		expect(clipText("x".repeat(50), 10, "").length, `an empty suffix still counts against the budget: ${clipText("x".repeat(50), 10, "").length}`).toBe(10);
		expect(clipText("x".repeat(50), 10).length, `the ellipsis still occupies 1 cell: ${clipText("x".repeat(50), 10).length}`).toBe(10);

		// A plain manager wait (no mode=all barrier) must also receive the subordinates' live progress snapshot before it expires.
		emit("m1", { kind: "wait_timeout", generation: 1 });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(toManager.length === 1 && toManager[0]?.name === "m1", `the manager should be woken on timeout: ${JSON.stringify(toManager)}`).toBeTruthy();
		expect(toManager[0]?.text.includes("current in-flight progress")
				&& toManager[0]?.text.includes(r1.taskId)
				&& toManager[0]?.text.includes("Alex(w1)")
				&& toManager[0]?.text.includes("tool edit")
				&& toManager[0]?.text.includes("updating runtime.ts")
				&& !toManager[0]?.text.includes(r2.taskId), `the manager timeout wake should attach this department's in-flight progress without mixing in other tasks: ${toManager[0]?.text}`).toBeTruthy();

		gates.get("w1").resolve();
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("wait gating: with no dispatched in-flight task or pending reply, boss, manager and ordinary members may not wait", async () => {
	const { checkMemberWait } = __load5;
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-guard-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Zhou", role: "manager", department: "fix" },
			{ name: "w1", codename: "Alex", role: "worker", department: "fix" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const gate = deferred();
		runtime.pool.runTask = async () => {
			await gate.promise;
			return { status: "done", text: "completed" };
		};

		// 1) Boss: no in-flight task and no running member -> wait is refused.
		const emptyBoss = runtime.checkBossWait({ mode: "any" }, false);
		expect(!emptyBoss.allowed && emptyBoss.reason.includes("nothing to wait for"), `with nothing in flight a boss wait should be rejected: ${JSON.stringify(emptyBoss)}`).toBeTruthy();
		// A talk sent this round -> allowed.
		expect(runtime.checkBossWait({ mode: "any" }, true).allowed, "a boss wait is allowed after the boss sent a talk this turn").toBe(true);

		// 2) Boss: an in-flight task -> allowed; explicitly naming a task that does not exist -> refused.
		const task = await runtime.createTask("w1", "fix the issue");
		expect(runtime.checkBossWait({ mode: "any" }, false).allowed, "a boss wait is allowed with an in-flight task").toBe(true);
		const wrongTarget = runtime.checkBossWait({ mode: "any", tasks: ["t-nonexistent"] }, false);
		expect(!wrongTarget.allowed, `a boss wait on a task that is not in flight should be rejected: ${JSON.stringify(wrongTarget)}`).toBeTruthy();

		// 3) A task finishes into pending_review and its member returns to idle -> wait is refused, pointing at the task awaiting review.
		gate.resolve();
		await runtime.settlePending(2000);
		const onlyReview = runtime.checkBossWait({ mode: "any" }, false);
		expect(!onlyReview.allowed && onlyReview.reason.includes(task.taskId), `with only tickets awaiting acceptance a wait should be rejected and the taskId named: ${JSON.stringify(onlyReview)}`).toBeTruthy();
		runtime.stop();

		// 4) Member side (worker/reviewer): no talk/blocker sent (or cleared by a fresh deliver/submission) -> refused; after talk/blocker -> allowed.
		const workerIdle = checkMemberWait({ role: "worker", awaitingReply: false, delegatedTasks: [] });
		expect(!workerIdle.allowed && workerIdle.reason.includes("deliver"), `a worker without a pending reply should have its wait rejected: ${JSON.stringify(workerIdle)}`).toBeTruthy();
		expect(checkMemberWait({ role: "worker", awaitingReply: true, delegatedTasks: [] }).allowed, "a worker wait is allowed after it sent a talk/blocker").toBe(true);

		// 5) Manager: no in-flight subordinate task and nothing awaiting a reply -> refused (naming the taskId when something awaits review); with an active/queued subordinate task -> allowed.
		const mgrReview = checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: [{ taskId: "t-sub-1", state: "pending_review" }],
		});
		expect(!mgrReview.allowed && mgrReview.reason.includes("t-sub-1"), `a manager with only subordinate tickets awaiting acceptance should have its wait rejected: ${JSON.stringify(mgrReview)}`).toBeTruthy();
		expect(checkMemberWait({
				role: "manager",
				awaitingReply: false,
				delegatedTasks: [{ taskId: "t-sub-2", state: "active" }],
			}).allowed, "a manager wait is allowed with subordinate tasks in flight").toBe(true);
		const mgrWrongTask = checkMemberWait({
			role: "manager",
			awaitingReply: false,
			requestedTasks: ["t-sub-1"],
			delegatedTasks: [
				{ taskId: "t-sub-1", state: "pending_review" },
				{ taskId: "t-sub-2", state: "active" },
			],
		});
		expect(!mgrWrongTask.allowed, "a manager's explicitly named subordinate task that is no longer in flight should reject the wait").toBeTruthy();
		expect(checkMemberWait({
				role: "manager",
				awaitingReply: false,
				requestedTasks: ["t-sub-2"],
				delegatedTasks: [{ taskId: "t-sub-2", state: "queued" }],
			}).allowed, "a manager's explicitly named subordinate task in flight should allow the wait").toBe(true);

		// 6) Non-manager (worker/reviewer): the tasks argument is always ignored, so the "is a subordinate task in flight" filter cannot refuse wrongly.
		for (const role of ["worker", "reviewer"]) {
			const withReply = checkMemberWait({
				role,
				awaitingReply: true,
				requestedTasks: ["t-sub-1"],
				delegatedTasks: [],
			});
			expect(withReply.allowed, `${role}: passing tasks after a talk/blocker should still allow the wait: ${JSON.stringify(withReply)}`).toBe(true);
			const idleWithTasks = checkMemberWait({
				role,
				awaitingReply: false,
				requestedTasks: ["t-sub-1"],
				delegatedTasks: [{ taskId: "t-sub-2", state: "active" }],
			});
			expect(!idleWithTasks.allowed, `${role}: passing tasks without a pending reply should still reject the wait: ${JSON.stringify(idleWithTasks)}`).toBeTruthy();
			const idleReason = "reason" in idleWithTasks ? idleWithTasks.reason : "";
			expect(!idleReason.includes("subordinate tasks") && !idleReason.includes("acceptance closing"), `${role}: the wait rejection must not use manager-only wording: ${idleReason}`).toBeTruthy();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("mode=all target: tasks passed by a non-manager are ignored so nobody is woken on someone else's taskId, while a manager still filters by tasks", async () => {
	const { waitBarrierTasks } = __load5;
	// 1) The rack trims the wait_barrier payload by role before dispatch: non-managers never carry tasks, managers pass it through untouched.
	expect(waitBarrierTasks("worker", ["t-other"]), "a worker's tasks should be discarded").toBe(undefined);
	expect(waitBarrierTasks("reviewer", ["t-other"]), "a reviewer's tasks should be discarded").toBe(undefined);
	expect(waitBarrierTasks("reviewer", ["t-other"]), "a reviewer's tasks should be discarded").toBe(undefined);
	expect(waitBarrierTasks(undefined, ["t-other"]), "with a missing role the tasks should be discarded").toBe(undefined);
	expect(JSON.stringify(waitBarrierTasks("manager", ["t-1", "t-2"])), "a manager's tasks should pass through unchanged").toBe(JSON.stringify(["t-1", "t-2"]));
	expect(waitBarrierTasks("manager", []), "a manager without tasks should not send that field").toBe(undefined);

	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-tasks-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} submitted` };
		};
		runtime.pool.insert = async () => "";
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "implementation A", false, "m1");
		const r2 = await runtime.talk("w2", "implementation B", false, "m1");

		// 2) A non-manager mode=all call with tasks: after trimming it matches the no-tasks form and never registers someone else's tasks as aggregation targets.
		const workerArmed = runtime.armWaitBarrier("w1", { tasks: waitBarrierTasks("worker", [r1.taskId, r2.taskId]), mode: "all" });
		expect(!workerArmed.armed && !internals(runtime).waitBarriers.get("w1"), `a worker must not register someone else's task as an aggregation target: ${JSON.stringify(workerArmed)}`).toBeTruthy();

		// 3) The manager still filters by tasks: only the explicitly watched one is registered.
		const mgrArmed = runtime.armWaitBarrier("m1", { tasks: waitBarrierTasks("manager", [r2.taskId]), mode: "all" });
		expect(mgrArmed.armed && mgrArmed.tracking.length === 1 && mgrArmed.tracking[0] === r2.taskId, `a manager should register aggregation targets only per tasks: ${JSON.stringify(mgrArmed)}`).toBeTruthy();
		for (const gate of gates.values()) gate.resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("armed.skipped receipts go to managers only: an empty mode=all aggregation from a non-manager stays waiting silently and the manager text is unchanged", async () => {
	const { waitSkippedNotice } = __load5;
	// 1) Role matrix: only the manager gets a skipped receipt; worker/reviewer keep waiting silently.
	expect(waitSkippedNotice("manager"), "the manager skipped receipt should be kept").toBe(true);
	for (const role of ["worker", "reviewer", undefined]) {
		expect(waitSkippedNotice(role), `non-managers (${role ?? "missing role"}) should not receive a skipped receipt`).toBe(false);
	}
	// Boss's skipped path leaves through the extension's own exit (steward.ts returns { skipped: true } directly) and never the member-event branch.
	expect(waitSkippedNotice("boss"), "the boss is not in the member-event branch and must not get a followUp inserted here").toBe(false);

	const dir = mkdtempSync(join(tmpdir(), "steward-skipped-notice-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const inserted: MemberMessage[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member) => ({ status: "done", text: `${member} submitted` });
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "event handler");

		// 2) Non-manager + mode=all + empty aggregation set: armed.skipped without inserting a followUp, so this copy does not interrupt the wait.
		emit("w1", { kind: "wait_barrier", generation: 1, mode: "all" });
		await runtime.settlePending(200);
		expect(inserted.length, `a worker's empty aggregation must not be interrupted by a skipped receipt: ${JSON.stringify(inserted)}`).toBe(0);
		expect(!internals(runtime).waitBarriers.get("w1"), "a worker's empty aggregation must not arm a barrier").toBeTruthy();

		// 3) Manager in the same scenario: it still inserts the verbatim receipt and the copy stays word-for-word identical.
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all" });
		await runtime.settlePending(200);
		expect(inserted.length === 1 && inserted[0]?.name === "m1", `the manager should receive one skipped receipt: ${JSON.stringify(inserted)}`).toBeTruthy();
		expect(inserted[0]?.text, `the manager skipped text must stay verbatim: ${inserted[0]?.text}`).toBe("[from steward]\nThe tasks you were waiting for have all ended or none are in flight; check the receipt and keep going.");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("mode=all explicit tasks filter by ownership: mixing in someone else's in-flight task no longer blocks the countdown, and an all-foreign list is skipped with unchanged text", async () => {
	const { waitBarrierOwnedBy } = __load5;
	// 1) Rule: a manager only counts in-flight tasks it dispatched itself; boss is the exception (a missing dispatcher or boss itself both count as its own).
	expect(waitBarrierOwnedBy("m1", { assigner: "m1" }), "a manager should own tasks it dispatched").toBe(true);
	expect(waitBarrierOwnedBy("m1", { assigner: "m2" }), "a manager should not own another manager's tasks").toBe(false);
	expect(waitBarrierOwnedBy("m1", undefined), "a task missing from the ledger is not one's own").toBe(false);
	expect(waitBarrierOwnedBy("boss", { assigner: "boss" }), "the boss should own tasks it dispatched").toBe(true);
	expect(waitBarrierOwnedBy("boss", {}), "a boss historical ledger entry without an assigner still counts as its own").toBe(true);
	expect(waitBarrierOwnedBy("boss", { assigner: "m1" }), "the boss should not own a manager's tasks").toBe(false);

	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-ownership-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "m2", codename: "Adam", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w3", codename: "Cory", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const inserted: MemberMessage[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} submitted` };
		};
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", deferred());
		gates.set("w3", deferred());
		const r1 = await runtime.talk("w1", "implementation A", false, "m1");
		const r3 = await runtime.talk("w3", "implementation B", false, "m2");
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "event handler");
		// w3 hangs on its own gate forever and settlePending's fallback timer is unref'd, so it cannot keep the event loop alive;
		// this polls until the conditions are met instead of waiting forever or guessing the timing.
		const waitFor = async (predicate: () => boolean, timeout = 2000) => {
			const deadline = Date.now() + timeout;
			while (Date.now() < deadline) {
				if (predicate()) return true;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return predicate();
		};

		// 2) Mixed list: tasks in flight elsewhere are filtered out and only its own r1 is registered.
		const mixed = runtime.armWaitBarrier("m1", { tasks: [r1.taskId, r3.taskId], mode: "all" });
		expect(mixed.armed && JSON.stringify(mixed.tracking) === JSON.stringify([r1.taskId]), `a mixed list should register only its own tasks: ${JSON.stringify(mixed)}`).toBeTruthy();

		// 3) Once its own task settles the count drops to zero and wakes immediately, never dragged to the one-hour fallback by r3.
		gates.get("w1").resolve();
		expect((await waitFor(() => inserted.length >= 1)) && inserted[0]?.name === "m1" && inserted[0]?.text.includes(r1.taskId), `a settled own task should wake the manager immediately: ${JSON.stringify(inserted)}`).toBeTruthy();
		expect(!inserted[0]?.text.includes(r3.taskId), `the wake receipt must not mix in someone else's task: ${inserted[0]?.text}`).toBeTruthy();

		// 4) Only tasks in flight elsewhere: skipped, and the manager receipt copy matches the R-28 agreement word for word.
		const others = runtime.armWaitBarrier("m1", { tasks: [r3.taskId], mode: "all" });
		expect(!others.armed && others.skipped === true && others.tracking.length === 0, `an all-foreign in-flight list should be skipped: ${JSON.stringify(others)}`).toBeTruthy();
		inserted.length = 0;
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r3.taskId] });
		await waitFor(() => inserted.length >= 1);
		expect(inserted.length === 1 &&
				inserted[0]?.text === "[from steward]\nThe tasks you were waiting for have all ended or none are in flight; check the receipt and keep going.", `the manager skipped text must stay verbatim: ${JSON.stringify(inserted)}`).toBeTruthy();

		// 5) Non-managers still wait silently (this change must not regress the R-28 semantics).
		emit("w3", { kind: "wait_barrier", generation: 1, mode: "all" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(inserted.length, `a non-manager must not be interrupted by a skipped receipt: ${JSON.stringify(inserted)}`).toBe(1);

		gates.get("w3").resolve();
		await waitFor(() => inserted.length >= 2);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("checkBossWait explicit tasks match armWaitBarrier: with cross-department runs, someone else's in-flight task is neither released nor answered with a wrong-text receipt", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-wait-ownership-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m2", codename: "Adam", role: "manager", department: "ops" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w3", codename: "Cory", role: "worker", department: "ops" },
		]);
		saveTeam(paths, team);
		const bossInbox: string[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossInbox.push(text);
			},
		});
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} submitted` };
		};
		runtime.pool.insert = async () => "";
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", deferred());
		gates.set("w3", deferred());
		const own = await runtime.talk("w1", "boss direct A", false);
		const foreign = await runtime.talk("w3", "cross-department B", false, "m2");
		const waitFor = async (predicate: () => boolean, timeout = 2000) => {
			const deadline = Date.now() + timeout;
			while (Date.now() < deadline) {
				if (predicate()) return true;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return predicate();
		};

		// 1) Mixed list (direct dispatch of its own plus another department's manager in flight): the gate allows it and the barrier aggregates only its own.
		expect(runtime.checkBossWait({ mode: "all", tasks: [own.taskId, foreign.taskId] }).allowed, "a list mixing in someone else's in-flight task should release the boss wait").toBe(true);
		const mixed = runtime.armWaitBarrier("boss", { mode: "all", tasks: [own.taskId, foreign.taskId] });
		expect(mixed.armed && JSON.stringify(mixed.tracking) === JSON.stringify([own.taskId]), `the boss barrier should register only its own tasks: ${JSON.stringify(mixed)}`).toBeTruthy();

		// 2) It wakes as soon as its own task settles, the receipt aggregates only its own side, and no copy contradicts the facts (no "all finished").
		gates.get("w1").resolve();
		expect(await waitFor(() => bossInbox.length >= 1), "a settled own task should wake the boss immediately").toBeTruthy();
		expect(bossInbox[0]?.includes(own.taskId) && !bossInbox[0]?.includes(foreign.taskId), `the wake receipt should aggregate only its own tasks: ${bossInbox[0]}`).toBeTruthy();
		expect(!bossInbox[0]?.includes("have all ended"), `the receipt must not claim the target has ended: ${bossInbox[0]}`).toBeTruthy();

		// 3) Only tasks in flight elsewhere: the gate refuses and the reason states truthfully that these were not dispatched by the caller.
		const foreignOnly = runtime.checkBossWait({ mode: "all", tasks: [foreign.taskId] });
		expect(foreignOnly.allowed, "an all-foreign list must not be released").toBe(false);
		const foreignReason = "reason" in foreignOnly ? foreignOnly.reason : "";
		expect(foreignReason.includes("not dispatched by you") && !foreignReason.includes("have all ended"), `the reason should truthfully cover "not dispatched by you": ${foreignReason}`).toBeTruthy();

		// 4) All of its own already finished: still refused, reusing the existing "finished / not in flight" copy.
		expect(await waitFor(() => runtime.checkBossWait({ mode: "any", tasks: [own.taskId] }).allowed === false), "nothing should be released once the own task settles").toBeTruthy();
		const ended = runtime.checkBossWait({ mode: "any", tasks: [own.taskId] });
		const endedReason = "reason" in ended ? ended.reason : "";
		expect(endedReason, `the text for one's own ended task should stay verbatim: ${endedReason}`).toBe("The given tasks have all ended or are not in flight; no need to wait. Accept/settle them, keep going, or end this turn.");

		gates.get("w3").resolve();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("boss wait timers: timeout/stall wakes mark boss running before Pi preflight and a released barrier batch suppresses the duplicate stall wake", async () => {
	const { default: registerSteward } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-wait-timers-"));
	const origStart = StewardRuntime.prototype.start;
	const captured: StewardRuntime[] = [];
	StewardRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const savedWaitSec = process.env.PI_STEWARD_WAIT_SECONDS;
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
		const tools = new Map<string, { execute(...args: unknown[]): Promise<{ terminate?: boolean }> }>();
		const sent: Array<{ message: { customType?: string; content?: string }; options?: { triggerTurn?: boolean } }> = [];
		const userMsgs: string[] = [];
		const pi = {
			registerCommand: () => {},
			registerTool: (def: { name: string; execute(...args: unknown[]): Promise<{ terminate?: boolean }> }) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: (payload: unknown, ctx: unknown) => unknown) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: (
				message: { customType?: string; content?: string },
				options?: { triggerTurn?: boolean },
			) => {
				sent.push({ message, options });
			},
			sendUserMessage: (text: string) => {
				userMsgs.push(text);
			},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
		};
		registerSteward(pi as unknown as ExtensionAPI);
		const ctx = {
			cwd: dir,
			hasUI: false,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: {
				getSessionId: () => "sess-wait-timers",
				getBranch: () => [],
				getEntries: () => [],
				getSessionFile: () => join(dir, "session.jsonl"),
			},
			ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
		};
		const emit = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		const waitTool = mustGet(tools, "wait", "boss wait tool");
		const armBossWait = async (params: Record<string, unknown>, beforeSettle?: (rt: StewardRuntime) => void) => {
			await emit("turn_start", {});
			// Simulate a talk sent in this turn so wait() has a live source to watch.
			await emit("tool_execution_end", { toolName: "talk", isError: false });
			const result = await waitTool.execute("w1", params, undefined, undefined, ctx);
			expect(result.terminate, "wait must end the current turn").toBe(true);
			const rt = captured.at(-1);
			if (!rt) throw new Error("wait execution should boot the steward runtime");
			// Keep one member running so the wait graph has a live edge instead of tripping the orphan-wait guard.
			rt.tracker.begin("w1", "t-1");
			beforeSettle?.(rt);
			await emit("agent_settled", { aborted: false });
			return rt;
		};
		const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
		try {
			process.env.PI_STEWARD_WAIT_SECONDS = "60";
			const stallText =
				"[STALLED] Member Alex (w1) may be stuck (task t-1) · 1m without activity\n\nLast operation:\n  model request started";
			const stubStall = (rt: StewardRuntime) => {
				rt.findIdleStalledTargets = () => ({
					targets: [
						{
							member: "w1",
							codename: "Alex",
							taskId: "t-1",
							silentMs: 60_000,
							lastOperation: "model request started",
							processAlive: true,
							requestOpen: true,
							compacting: false,
						},
					],
					text: stallText,
				});
			};

			// 1) Plain wait with idleTimeoutMs: the stall wake fires (no barrier batch), and bossState flips running before Pi's async preflight.
			const rt1 = await armBossWait({ idleTimeoutMs: 1_000 }, stubStall);
			await delay(650);
			expect(
				sent.length === 1 && sent[0]?.message.customType === "steward-wait" && String(sent[0]?.message.content).includes(stallText),
				`the stall timer should send one stall wake card: ${JSON.stringify(sent)}`,
			).toBeTruthy();
			expect(rt1.bossState, `the stall wake must mark boss running before Pi preflight, actual ${rt1.bossState}`).toBe("running");

			// 2) Merged wait (events barrier) already buffered a routine receipt: releasing it delivers a batch, so the stall timer must not send a second wake.
			sent.length = 0;
			userMsgs.length = 0;
			const rt2 = await armBossWait({ events: ["delivery"], idleTimeoutMs: 1_000 }, (rt) => {
				stubStall(rt);
				expect(
					rt.announceToBoss("buffered routine progress", false, { eventType: "progress", deferrable: true }),
					"precondition: the progress receipt must be buffered by the events barrier",
				).toBe(false);
			});
			await delay(650);
			expect(
				userMsgs.length === 1 && userMsgs[0]?.includes("buffered routine progress"),
				`releasing the barrier must deliver the buffered batch once: ${JSON.stringify(userMsgs)}`,
			).toBeTruthy();
			expect(sent.length, `the released batch already woke the boss, so no duplicate stall wake may be sent: ${JSON.stringify(sent)}`).toBe(0);
			expect(rt2.bossState, `the released batch wake must leave boss running, actual ${rt2.bossState}`).toBe("running");

			// 2b) A merged wait barrier with no buffered receipt releases nothing, so the stall card must still be sent once.
			sent.length = 0;
			userMsgs.length = 0;
			const rt2b = await armBossWait({ events: ["delivery"], idleTimeoutMs: 1_000 }, stubStall);
			await delay(650);
			expect(
				sent.length === 1 && String(sent[0]?.message.content).includes(stallText) && userMsgs.length === 0,
				`an empty barrier release must still deliver the stall card: ${JSON.stringify({ sent, userMsgs })}`,
			).toBeTruthy();
			expect(rt2b.bossState, `the stall card wake must mark boss running, actual ${rt2b.bossState}`).toBe("running");

			// 3) Fallback timeout wake also marks boss running before sending.
			sent.length = 0;
			userMsgs.length = 0;
			process.env.PI_STEWARD_WAIT_SECONDS = "0.05";
			const rt3 = await armBossWait({});
			await delay(150);
			expect(
				sent.length === 1 && sent[0]?.message.customType === "steward-wait" && String(sent[0]?.message.content).includes("Wait timeout"),
				`the timeout timer should send one timeout wake card: ${JSON.stringify(sent)}`,
			).toBeTruthy();
			expect(rt3.bossState, `the timeout wake must mark boss running before Pi preflight, actual ${rt3.bossState}`).toBe("running");
		} finally {
			await emit("session_shutdown", { reason: "exit" });
		}
	} finally {
		StewardRuntime.prototype.start = origStart;
		if (savedWaitSec === undefined) delete process.env.PI_STEWARD_WAIT_SECONDS;
		else process.env.PI_STEWARD_WAIT_SECONDS = savedWaitSec;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("bare wait() refuses when Boss or Manager owns awaiting_settlement or blocked workflows, while explicit targets/events/talk bypass cleanly", async () => {
	const { checkMemberWait } = __load5;
	const dir = freshTemplateRepo("wait-unhandled-wf");
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
			{ name: "e1", codename: "Eli", role: "worker", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
			{ name: "w3", codename: "Cy", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const gate2 = deferred();
		runtime.pool.runTask = async (member) => {
			if (member === "w2") {
				await gate2.promise;
				return { status: "done", text: "done" };
			}
			if (member === "w3") {
				const active = runtime.assignedTasksOf("w3").find((t) => t.state === "active");
				if (active) {
					await runtime.handleMemberRpc("w3", {
						kind: "deliver",
						requestId: `del-${active.taskId}`,
						generation: 1,
						taskId: active.taskId,
						fields: { summary: "Implemented C" },
						body: "Done C",
					});
				}
			}
			return { status: "done", text: "done" };
		};

		// 1) Boss launches wf1 (no deliver -> blocked), wf3 (delivers on git worktree -> awaiting_settlement), and wf2 (still running).
		const wf1 = await runtime.createWf("boss", { target: "w1", goal: "Write A" });
		expect(wf1.ok && wf1.wfId, wf1.message).toBeTruthy();
		const wf3 = await runtime.createWf("boss", { target: "w3", goal: "Write C" });
		expect(wf3.ok && wf3.wfId, wf3.message).toBeTruthy();
		const wf2 = await runtime.createWf("boss", { target: "w2", goal: "Write B" });
		expect(wf2.ok && wf2.wfId, wf2.message).toBeTruthy();

		// Wait until wf1 reaches blocked and wf3 reaches awaiting_settlement while wf2 stays running.
		const deadline = Date.now() + 4000;
		let bothFlagged = false;
		while (Date.now() < deadline) {
			const res = runtime.checkBossWait({ mode: "any" }, false);
			if (!res.allowed && res.reason.includes(wf1.wfId!) && res.reason.includes(wf3.wfId!)) {
				bothFlagged = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(bothFlagged, "bare wait() must refuse once Boss owns blocked and awaiting_settlement workflows").toBe(true);

		const bareRefused = runtime.checkBossWait({ mode: "any" }, false);
		expect(bareRefused.allowed).toBe(false);
		if (!bareRefused.allowed) {
			expect(bareRefused.reason).toContain(`awaiting_settlement: ${wf3.wfId!}`);
			expect(bareRefused.reason).toContain(`blocked: ${wf1.wfId!}`);
			expect(bareRefused.reason).toContain("wait({ targets:");
		}

		// Explicit targets / events / awaitingReply MUST still be allowed.
		expect(runtime.checkBossWait({ mode: "all", tasks: [wf2.wfId!] }, false).allowed).toBe(true);
		expect(runtime.checkBossWait({ mode: "any", tasks: [wf2.wfId!] }, false).allowed).toBe(true);
		expect(runtime.checkBossWait({ mode: "any", events: ["delivery"] }, false).allowed).toBe(true);
		expect(runtime.checkBossWait({ mode: "any" }, true).allowed).toBe(true);

		// Once wf1 and wf3 are settled, bare wait() is allowed again while wf2 runs (even though w1 and w3 are now idle!).
		const fin1 = await runtime.finishWf("boss", { wfId: wf1.wfId!, outcome: "cancelled" });
		expect(fin1.ok, fin1.message).toBe(true);
		const fin3 = await runtime.finishWf("boss", { wfId: wf3.wfId!, outcome: "done" });
		expect(fin3.ok, fin3.message).toBe(true);
		expect(runtime.checkBossWait({ mode: "any" }, false).allowed, "idle members must never block bare wait() once unhandled workflows are settled").toBe(true);

		gate2.resolve();
		await runtime.settlePending(3000);
		runtime.stop();

		// 2) Manager checkMemberWait: bare wait() refuses when awaiting_settlement or blocked workflows exist, even with other work in flight.
		const mgrBareBlocked = checkMemberWait({
			role: "manager",
			awaitingReply: false,
			activeWorkflowIds: new Set(["wf-run"]),
			awaitingSettlementWorkflowIds: ["wf-ready"],
			blockedWorkflowIds: ["wf-stuck"],
			delegatedTasks: [{ taskId: "t-run", state: "active" }],
		});
		expect(mgrBareBlocked.allowed).toBe(false);
		if (!mgrBareBlocked.allowed) {
			expect(mgrBareBlocked.reason).toContain("awaiting_settlement: wf-ready");
			expect(mgrBareBlocked.reason).toContain("blocked: wf-stuck");
			expect(mgrBareBlocked.reason).toContain("wait({ targets:");
		}

		// Manager explicit targets, events, or awaitingReply bypass cleanly.
		expect(
			checkMemberWait({
				role: "manager",
				awaitingReply: false,
				activeWorkflowIds: new Set(["wf-run"]),
				awaitingSettlementWorkflowIds: ["wf-ready"],
				blockedWorkflowIds: ["wf-stuck"],
				requestedTasks: ["wf-run"],
				delegatedTasks: [{ taskId: "t-run", state: "active" }],
			}).allowed,
		).toBe(true);
		expect(
			checkMemberWait({
				role: "manager",
				awaitingReply: false,
				activeWorkflowIds: new Set(["wf-run"]),
				awaitingSettlementWorkflowIds: ["wf-ready"],
				requestedEvents: ["delivery"],
				delegatedTasks: [{ taskId: "t-run", state: "active" }],
			}).allowed,
		).toBe(true);
		expect(
			checkMemberWait({
				role: "manager",
				awaitingReply: true,
				activeWorkflowIds: new Set(["wf-run"]),
				awaitingSettlementWorkflowIds: ["wf-ready"],
				delegatedTasks: [{ taskId: "t-run", state: "active" }],
			}).allowed,
		).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
